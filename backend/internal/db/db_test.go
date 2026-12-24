package db

import (
	"context"
	"math"
	"slices"
	"testing"

	"kept/internal/proto"
)

var ctx = context.Background()

func must[T any](t *testing.T) func(T, error) T {
	return func(v T, err error) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
}

func ok(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func send(t *testing.T, d *DB, conv int64, from User, body string, replyTo *int64) proto.Message {
	t.Helper()
	m, err := d.InsertMessage(ctx, conv, from, body, replyTo, nil, nil)
	if err != nil || m == nil {
		t.Fatalf("sending %q: %v", body, err)
	}
	return *m
}

func ptr[T any](v T) *T { return &v }

func TestMigrationsMatchSqlxHistory(t *testing.T) {
	all, err := loadMigrations()
	ok(t, err)
	if len(all) == 0 || all[0].version != 1 || all[0].description != "init" {
		t.Fatalf("first migration: %+v", all[0])
	}
	// The descriptions sqlx derived from the file names.
	for _, m := range all {
		if m.version == 13 && m.description != "keep or fade" {
			t.Fatalf("description of 13: %q", m.description)
		}
	}
	d := NewTestDB(t)
	report, err := CheckMigrations(ctx, d.pool.Config().ConnString())
	ok(t, err)
	if report == "" {
		t.Fatal("empty report")
	}
	// Running again changes nothing.
	ok(t, Migrate(ctx, d.pool))
}

func TestUsernamesAreUniqueCaseInsensitively(t *testing.T) {
	d := NewTestDB(t)
	TestUser(t, d, "alice")
	if u := must[*User](t)(d.CreateUser(ctx, "Alice", "hash", 1, "other-code")); u != nil {
		t.Fatal("second Alice was created")
	}
	found := must[*User](t)(d.UserByName(ctx, "ALICE"))
	if found.Username != "alice" {
		t.Fatal(found.Username)
	}
}

func TestHandleLookupNeedsTheExactDiscriminator(t *testing.T) {
	d := NewTestDB(t)
	alice := TestUser(t, d, "alice")
	p := must[ProfileFields](t)(d.ProfileFields(ctx, alice.ID))
	if must[*User](t)(d.UserByHandle(ctx, "ALICE", p.Discriminator)) == nil {
		t.Fatal("not found by handle")
	}
	if must[*User](t)(d.UserByHandle(ctx, "alice", (p.Discriminator+1)%10000)) != nil {
		t.Fatal("found with the wrong number")
	}
}

func TestARecoveryCodeWorksOnceAndNewCodesReplaceOld(t *testing.T) {
	d := NewTestDB(t)
	alice, bob := TestUser(t, d, "alice"), TestUser(t, d, "bob")
	ok(t, d.SetRecoveryCodes(ctx, alice.ID, []string{"a", "b"}))
	if n := must[int64](t)(d.RecoveryCodesLeft(ctx, alice.ID)); n != 2 {
		t.Fatal(n)
	}
	take := func(u User, code string) bool { return must[bool](t)(d.TakeRecoveryCode(ctx, u.ID, code)) }
	if take(bob, "a") || !take(alice, "a") || take(alice, "a") {
		t.Fatal("codes must work once, for their owner")
	}
	ok(t, d.SetRecoveryCodes(ctx, alice.ID, []string{"c"}))
	if take(alice, "b") || !take(alice, "c") {
		t.Fatal("new codes must replace the old")
	}
}

func TestChatKeysNeedEveryMemberAndResetWhenMembersChange(t *testing.T) {
	d := NewTestDB(t)
	a, b, c := TestUser(t, d, "a1"), TestUser(t, d, "b1"), TestUser(t, d, "c1")
	ab := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	if e := must[*int32](t)(d.CurrentEpoch(ctx, ab)); e != nil {
		t.Fatal("a new chat has no keys")
	}
	refused := func(epoch int32, keys []WrappedFor) bool {
		return must[string](t)(d.AddConversationKey(ctx, ab, epoch, keys)) != ""
	}
	both := []WrappedFor{{a.ID, "wa"}, {b.ID, "wb"}}
	if !refused(1, []WrappedFor{{a.ID, "wa"}}) || !refused(2, both) || refused(1, both) {
		t.Fatal("keys must be for every member, at the next epoch")
	}
	if e := must[*int32](t)(d.CurrentEpoch(ctx, ab)); e == nil || *e != 1 {
		t.Fatal("epoch 1 must be current")
	}
	if k := must[[]EpochKeyRow](t)(d.MyConversationKeys(ctx, ab, b.ID)); !slices.Equal(k, []EpochKeyRow{{1, "wb"}}) {
		t.Fatal(k)
	}
	// The same epoch twice (two devices at once): the second is told.
	if !refused(1, both) {
		t.Fatal("the same epoch twice")
	}

	g := must[int64](t)(d.CreateGroup(ctx, a.ID, "g", []int64{b.ID}))
	if r := must[string](t)(d.AddConversationKey(ctx, g, 1, []WrappedFor{{a.ID, "x"}, {b.ID, "y"}})); r != "" {
		t.Fatal(r)
	}
	must[bool](t)(d.AddMember(ctx, g, c.ID))
	if e := must[*int32](t)(d.CurrentEpoch(ctx, g)); e != nil {
		t.Fatal("a new member must reset the key")
	}
	// c gets keys from the next epoch on, not the earlier ones.
	if r := must[string](t)(d.AddConversationKey(ctx, g, 2, []WrappedFor{{a.ID, "x2"}, {b.ID, "y2"}, {c.ID, "z2"}})); r != "" {
		t.Fatal(r)
	}
	if k := must[[]EpochKeyRow](t)(d.MyConversationKeys(ctx, g, c.ID)); !slices.Equal(k, []EpochKeyRow{{2, "z2"}}) {
		t.Fatal(k)
	}
}

func TestKeysAndRecoveryBoxes(t *testing.T) {
	d := NewTestDB(t)
	a := TestUser(t, d, "a1")
	if k := must[AccountKeys](t)(d.AccountKeys(ctx, a.ID)); k.Kdf != "legacy" {
		t.Fatal(k.Kdf)
	}
	ok(t, d.SetAccountKeys(ctx, a.ID, "h", "salt", "pub", "box", []RecoveryRow{{"c1", "b1"}}))
	k := must[AccountKeys](t)(d.AccountKeys(ctx, a.ID))
	if k.Kdf != "v1" || *k.Salt != "salt" || *k.PublicKey != "pub" || *k.KeyBox != "box" {
		t.Fatalf("%+v", k)
	}
	if b := must[*string](t)(d.RecoveryBox(ctx, a.ID, "c1")); b == nil || *b != "b1" {
		t.Fatal("recovery box")
	}
	if b := must[*string](t)(d.RecoveryBox(ctx, a.ID, "nope")); b != nil {
		t.Fatal("a wrong code opens nothing")
	}
	kdf, _, found, err := d.Prelogin(ctx, "A1")
	ok(t, err)
	if !found || kdf != "v1" {
		t.Fatal("prelogin")
	}
	if _, _, found, _ := d.Prelogin(ctx, "nobody"); found {
		t.Fatal("prelogin for nobody")
	}
}

func TestAClientKeyIsStoredOncePerSender(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	ab := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	first := must[*proto.Message](t)(d.InsertMessage(ctx, ab, a, "hi", nil, nil, ptr("k1")))
	if _, err := d.InsertMessage(ctx, ab, a, "hi", nil, nil, ptr("k1")); !IsUniqueViolation(err) {
		t.Fatalf("expected a unique violation, got %v", err)
	}
	if found := must[*proto.Message](t)(d.MessageByClientKey(ctx, a.ID, "k1")); found.ID != first.ID {
		t.Fatal("found another message")
	}
	// Keys belong to their sender; no key at all never clashes.
	must[*proto.Message](t)(d.InsertMessage(ctx, ab, b, "hi", nil, nil, ptr("k1")))
	send(t, d, ab, a, "x", nil)
	send(t, d, ab, a, "y", nil)
	if m := must[*proto.Message](t)(d.MessageByClientKey(ctx, a.ID, "k2")); m != nil {
		t.Fatal("k2 was never used")
	}
}

func bodies(msgs []proto.Message) []string {
	out := []string{}
	for _, m := range msgs {
		out = append(out, m.Body)
	}
	return out
}

func TestHistoryPagesBackwardsWithinOneConversation(t *testing.T) {
	d := NewTestDB(t)
	a, b, c := TestUser(t, d, "a1"), TestUser(t, d, "b1"), TestUser(t, d, "c1")
	ab := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	ac := must[int64](t)(d.DirectConversation(ctx, a.ID, c.ID))
	for i := range 5 {
		send(t, d, ab, a, "ab"+string(rune('0'+i)), nil)
		send(t, d, ac, a, "ac"+string(rune('0'+i)), nil)
	}
	page := must[[]proto.Message](t)(d.History(ctx, ab, nil, 3))
	if got := bodies(page); !slices.Equal(got, []string{"ab2", "ab3", "ab4"}) {
		t.Fatal(got)
	}
	older := must[[]proto.Message](t)(d.History(ctx, ab, &page[0].ID, 10))
	if got := bodies(older); !slices.Equal(got, []string{"ab0", "ab1"}) {
		t.Fatal(got)
	}
}

func TestReadMarksOnlyMoveForwardToRealMessages(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	conv := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	m1 := send(t, d, conv, b, "1", nil)
	m2 := send(t, d, conv, b, "2", nil)
	if r := must[*int64](t)(d.MarkRead(ctx, conv, a.ID, math.MaxInt64)); r == nil || *r != m2.ID {
		t.Fatal("read mark must clamp to the newest message")
	}
	if r := must[*int64](t)(d.MarkRead(ctx, conv, a.ID, m1.ID)); r != nil {
		t.Fatal("read marks never move back")
	}
	if s := must[[]proto.Conversation](t)(d.Conversations(ctx, a, nil)); s[0].Unread != 0 {
		t.Fatal(s[0].Unread)
	}
}

func TestRepliesEditsAndDeletes(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	conv := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	original := send(t, d, conv, a, "question?", nil)
	reply := send(t, d, conv, b, "answer", &original.ID)
	if q := reply.ReplyTo; q == nil || q.From != "a1" || q.Body != "question?" {
		t.Fatalf("%+v", q)
	}
	ok(t, d.EditMessage(ctx, original.ID, "better question?"))
	if m := must[*proto.Message](t)(d.Message(ctx, original.ID)); m.EditedAt == nil {
		t.Fatal("not marked edited")
	}
	ok(t, d.DeleteMessage(ctx, original.ID))
	if m := must[*proto.Message](t)(d.Message(ctx, original.ID)); !m.Deleted || m.Body != "" {
		t.Fatal("not erased")
	}
	if m := must[*proto.Message](t)(d.Message(ctx, reply.ID)); !m.ReplyTo.Deleted {
		t.Fatal("the reply must show the quote is gone")
	}
}

func TestChatsWithoutAContactAreFoundAndDeleted(t *testing.T) {
	d := NewTestDB(t)
	a, b, c := TestUser(t, d, "a1"), TestUser(t, d, "b1"), TestUser(t, d, "c1")
	ok(t, d.PutContact(ctx, a.ID, b.ID, "accepted", nil))
	ab := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	ac := must[int64](t)(d.DirectConversation(ctx, a.ID, c.ID))
	send(t, d, ac, a, "hello", nil)
	if got := must[[]int64](t)(d.ChatsWithoutContact(ctx)); !slices.Equal(got, []int64{ac}) {
		t.Fatal(got)
	}
	if id := must[*int64](t)(d.DirectBetween(ctx, c.ID, a.ID)); id == nil || *id != ac {
		t.Fatal("direct between")
	}
	ok(t, d.DeleteConversation(ctx, ac))
	if got := must[[]int64](t)(d.ChatsWithoutContact(ctx)); len(got) != 0 {
		t.Fatal(got)
	}
	if id := must[*int64](t)(d.DirectBetween(ctx, a.ID, b.ID)); id == nil || *id != ab {
		t.Fatal("the contacts' chat stays")
	}
}

func TestDirectConversationIsSharedByThePair(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	first := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	if again := must[int64](t)(d.DirectConversation(ctx, b.ID, a.ID)); again != first {
		t.Fatal("two chats for one pair")
	}
	if ids := must[[]int64](t)(d.MemberIDs(ctx, first)); len(ids) != 2 {
		t.Fatal(ids)
	}
}

func TestGroupsHandOverOwnershipAndVanishWhenEmpty(t *testing.T) {
	d := NewTestDB(t)
	a, b, c := TestUser(t, d, "a1"), TestUser(t, d, "b1"), TestUser(t, d, "c1")
	g := must[int64](t)(d.CreateGroup(ctx, a.ID, "trip", []int64{b.ID, c.ID}))
	send(t, d, g, b, "hi all", nil)
	forC := must[[]proto.Conversation](t)(d.Conversations(ctx, c, nil))
	if len(forC[0].Members) != 3 || forC[0].Unread != 1 {
		t.Fatalf("%+v", forC[0])
	}
	if !must[bool](t)(d.RemoveMember(ctx, g, a.ID)) {
		t.Fatal("not removed")
	}
	if m := must[*Membership](t)(d.Membership(ctx, g, b.ID)); m.Role != proto.RoleOwner {
		t.Fatal("ownership must pass on")
	}
	must[bool](t)(d.RemoveMember(ctx, g, b.ID))
	must[bool](t)(d.RemoveMember(ctx, g, c.ID))
	if got := must[[]proto.Conversation](t)(d.Conversations(ctx, c, &g)); len(got) != 0 {
		t.Fatal("the empty group must be gone")
	}
}

func TestPollsKeepTheirOrderAndVotesReplace(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	conv := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	m := must[proto.Message](t)(d.InsertPollMessage(ctx, conv, a, "Dinner?", proto.PollKindPoll, false,
		[]string{"Friday", "Saturday", "Sunday"}))
	poll := m.Poll
	var texts []string
	for _, it := range poll.Items {
		texts = append(texts, it.Text)
	}
	if !slices.Equal(texts, []string{"Friday", "Saturday", "Sunday"}) {
		t.Fatal(texts)
	}
	fri, sat := poll.Items[0].ID, poll.Items[1].ID
	vote := func(items ...int64) bool { return must[bool](t)(d.SetVotes(ctx, poll.ID, b.ID, items)) }
	if !vote(fri) || !vote(sat) {
		t.Fatal("votes refused")
	}
	// An item from nowhere is refused, and nothing changes.
	if vote(fri, 999_999) {
		t.Fatal("a vote for no such item")
	}
	after := must[*proto.Message](t)(d.Message(ctx, m.ID)).Poll
	if len(after.Items[0].Votes) != 0 || !slices.Equal(after.Items[1].Votes, []string{"b1"}) {
		t.Fatalf("%+v", after.Items)
	}
	// Deleting the message takes the poll with it.
	ok(t, d.DeleteMessage(ctx, m.ID))
	if p := must[*PollMeta](t)(d.PollMeta(ctx, poll.ID)); p != nil {
		t.Fatal("the poll must go")
	}
}

func TestFadedMessagesGoButKeptOnesStay(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	conv := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	before := send(t, d, conv, a, "stays", nil)
	if before.FadeAt != nil {
		t.Fatal("no fading yet")
	}
	ok(t, d.SetFade(ctx, conv, ptr(int32(3600)), a.ID))
	fading := send(t, d, conv, a, "fades", nil)
	kept := send(t, d, conv, b, "kept", nil)
	if fading.FadeAt == nil {
		t.Fatal("must fade")
	}
	ok(t, d.SetKept(ctx, kept.ID, &a.ID))
	// Pretend the hour has passed.
	_, err := d.pool.Exec(ctx, "UPDATE messages SET fade_at = now() - interval '1 minute' WHERE fade_at IS NOT NULL")
	ok(t, err)
	faded := must[Faded](t)(d.TakeFaded(ctx, 100))
	if !slices.Equal(faded.Messages, []FadedMessage{{conv, fading.ID}}) {
		t.Fatal(faded.Messages)
	}
	if got := bodies(must[[]proto.Message](t)(d.History(ctx, conv, nil, 10))); !slices.Equal(got, []string{"stays", "kept"}) {
		t.Fatal(got)
	}
	if shelf := must[[]proto.Message](t)(d.KeptMessages(ctx, conv)); *shelf[0].KeptBy != "a1" {
		t.Fatal("kept by")
	}
}

func TestOnlyDueMessagesAreTakenAndOnlyOnce(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	conv := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	now := NowMillis()
	must[int64](t)(d.InsertScheduled(ctx, conv, a.ID, "past", nil, now-1000))
	later := must[int64](t)(d.InsertScheduled(ctx, conv, a.ID, "later", nil, now+3_600_000))
	due := must[[]DueMessage](t)(d.TakeDue(ctx, 10))
	if len(due) != 1 || due[0].Body != "past" {
		t.Fatalf("%+v", due)
	}
	if again := must[[]DueMessage](t)(d.TakeDue(ctx, 10)); len(again) != 0 {
		t.Fatal("taken twice")
	}
	if w := must[[]proto.ScheduledMessage](t)(d.ScheduledIn(ctx, a.ID, conv)); len(w) != 1 {
		t.Fatal(w)
	}
	// Someone else cannot take or move it.
	if m := must[*DueMessage](t)(d.TakeScheduled(ctx, later, b.ID)); m != nil {
		t.Fatal("taken by someone else")
	}
	if c := must[*int64](t)(d.Reschedule(ctx, later, b.ID, now)); c != nil {
		t.Fatal("moved by someone else")
	}
	if c := must[*int64](t)(d.Reschedule(ctx, later, a.ID, now)); c == nil || *c != conv {
		t.Fatal("not moved")
	}
	if due := must[[]DueMessage](t)(d.TakeDue(ctx, 10)); due[0].Body != "later" {
		t.Fatal(due)
	}
}

func names(entries []proto.ContactEntry) []string {
	out := []string{}
	for _, e := range entries {
		out = append(out, e.Username)
	}
	return out
}

func TestOneContactRowPerPairWhoeverAsked(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	ok(t, d.PutContact(ctx, a.ID, b.ID, "pending", nil))
	ok(t, d.PutContact(ctx, b.ID, a.ID, "accepted", nil))
	row := must[*ContactRow](t)(d.ContactBetween(ctx, a.ID, b.ID))
	if row.RequesterID != b.ID || row.Status != "accepted" {
		t.Fatalf("%+v", row)
	}
	if !must[bool](t)(d.AreContacts(ctx, b.ID, a.ID)) {
		t.Fatal("not contacts")
	}
}

func TestDeclinesAndBlocksStayPrivate(t *testing.T) {
	d := NewTestDB(t)
	a, b, c := TestUser(t, d, "a1"), TestUser(t, d, "b1"), TestUser(t, d, "c1")
	ok(t, d.PutContact(ctx, a.ID, b.ID, "declined", nil))
	ok(t, d.PutContact(ctx, a.ID, c.ID, "blocked", &c.ID))
	offline := func(int64) bool { return false }
	forA := must[proto.ContactList](t)(d.ContactList(ctx, a.ID, offline))
	if !slices.Equal(names(forA.Outgoing), []string{"b1"}) || len(forA.Blocked) != 0 || len(forA.Contacts) != 0 {
		t.Fatalf("%+v", forA)
	}
	if forB := must[proto.ContactList](t)(d.ContactList(ctx, b.ID, offline)); len(forB.Incoming) != 0 {
		t.Fatal("b must not see a declined request")
	}
	if forC := must[proto.ContactList](t)(d.ContactList(ctx, c.ID, offline)); !slices.Equal(names(forC.Blocked), []string{"a1"}) {
		t.Fatal(forC.Blocked)
	}
}

func TestASingleUseLinkWorksOnce(t *testing.T) {
	d := NewTestDB(t)
	a := TestUser(t, d, "a1")
	must[proto.InviteLink](t)(d.CreateInvite(ctx, a.ID, "once", ptr(int32(1)), ptr(int64(24))))
	if o := must[*User](t)(d.ExtraInviteOwner(ctx, "once")); o == nil || o.ID != a.ID {
		t.Fatal("owner")
	}
	if !must[bool](t)(d.UseInvite(ctx, "once")) || must[bool](t)(d.UseInvite(ctx, "once")) {
		t.Fatal("a single-use link must work once")
	}
	if o := must[*User](t)(d.ExtraInviteOwner(ctx, "once")); o != nil {
		t.Fatal("used up")
	}
	if l := must[[]proto.InviteLink](t)(d.ActiveInvites(ctx, a.ID)); len(l) != 0 {
		t.Fatal(l)
	}
}

func TestBoundariesDefaultToAllowed(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	if got := must[proto.Boundaries](t)(d.Boundaries(ctx, a.ID, b.ID)); got != proto.DefaultBoundaries() {
		t.Fatal(got)
	}
	closed := proto.Boundaries{Groups: false, Status: true}
	ok(t, d.SetBoundaries(ctx, a.ID, b.ID, closed))
	if got := must[proto.Boundaries](t)(d.Boundaries(ctx, a.ID, b.ID)); got != closed {
		t.Fatal(got)
	}
	// Only one direction.
	if got := must[proto.Boundaries](t)(d.Boundaries(ctx, b.ID, a.ID)); got != proto.DefaultBoundaries() {
		t.Fatal(got)
	}
}

func TestPicturesAreSeenByContactsAndChatPartnersOnly(t *testing.T) {
	d := NewTestDB(t)
	a, b, c, x := TestUser(t, d, "a1"), TestUser(t, d, "b1"), TestUser(t, d, "c1"), TestUser(t, d, "d1")
	if v := must[*int64](t)(d.SetUserAvatar(ctx, a.ID, &Pictures{[]byte("small"), []byte("large")})); v == nil {
		t.Fatal("no version")
	}
	// Lists get the small copy, the full-screen view the large one.
	if p := must[*AvatarImage](t)(d.UserAvatar(ctx, a.ID, false)); string(p.JPEG) != "small" {
		t.Fatal(string(p.JPEG))
	}
	if p := must[*AvatarImage](t)(d.UserAvatar(ctx, a.ID, true)); string(p.JPEG) != "large" {
		t.Fatal(string(p.JPEG))
	}
	ok(t, d.PutContact(ctx, a.ID, b.ID, "accepted", nil))
	must[int64](t)(d.CreateGroup(ctx, c.ID, "club", []int64{a.ID}))
	sees := func(viewer User) bool { return must[bool](t)(d.CanSeeAvatar(ctx, viewer.ID, a.ID)) }
	if !sees(a) || !sees(b) || !sees(c) || sees(x) {
		t.Fatal("who sees the picture")
	}
	if v := must[*int64](t)(d.SetUserAvatar(ctx, a.ID, nil)); v != nil {
		t.Fatal("removed picture has a version")
	}
	if p := must[*AvatarImage](t)(d.UserAvatar(ctx, a.ID, false)); p != nil {
		t.Fatal("picture not removed")
	}
}

func TestLiveLocationsMoveUntilStopped(t *testing.T) {
	d := NewTestDB(t)
	a, b := TestUser(t, d, "a1"), TestUser(t, d, "b1")
	ab := must[int64](t)(d.DirectConversation(ctx, a.ID, b.ID))
	once := must[*proto.Message](t)(d.InsertLocationMessage(ctx, ab, a, "kx1:here", nil))
	if once.Body != "kx1:here" || once.Location.LiveUntil != nil {
		t.Fatalf("%+v", once)
	}
	// A place sent once does not move.
	if must[bool](t)(d.MoveLocation(ctx, once.ID, "kx1:there")) {
		t.Fatal("moved a place sent once")
	}
	live := must[*proto.Message](t)(d.InsertLocationMessage(ctx, ab, a, "kx1:here", ptr(uint32(15))))
	if live.Location.LiveUntil == nil {
		t.Fatal("not live")
	}
	if !must[bool](t)(d.MoveLocation(ctx, live.ID, "kx1:there")) {
		t.Fatal("not moved")
	}
	if m := must[*proto.Message](t)(d.Message(ctx, live.ID)); m.Body != "kx1:there" {
		t.Fatal(m.Body)
	}
	if !must[bool](t)(d.StopLocation(ctx, live.ID)) || must[bool](t)(d.MoveLocation(ctx, live.ID, "kx1:elsewhere")) {
		t.Fatal("stopping")
	}
	// Deleting the message takes the place with it.
	ok(t, d.DeleteMessage(ctx, live.ID))
	if m := must[*proto.Message](t)(d.Message(ctx, live.ID)); m.Location != nil {
		t.Fatal("place not removed")
	}
}
