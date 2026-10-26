use std::collections::HashMap;

use proto::{Conversation, ConversationKind, Member, Message, ReplyPreview, Role};

use super::messages::{MESSAGE_COLUMNS, MESSAGE_JOINS, MessageRow};
use super::{Db, User};

/// Your membership in a conversation.
#[derive(Debug, Clone)]
pub struct Membership {
    pub kind: ConversationKind,
    pub role: Role,
}

fn kind(s: &str) -> ConversationKind {
    if s == "group" {
        ConversationKind::Group
    } else {
        ConversationKind::Direct
    }
}

fn role(s: &str) -> Role {
    if s == "owner" {
        Role::Owner
    } else {
        Role::Member
    }
}

#[derive(sqlx::FromRow)]
struct SummaryRow {
    id: i64,
    kind: String,
    title: Option<String>,
    created_at: i64,
    last_id: Option<i64>,
    unread: i64,
    unread_mentions: i64,
    fade_after_secs: Option<i32>,
    fade_set_by: Option<String>,
    avatar: Option<i64>,
    color: Option<String>,
    description: Option<String>,
}

#[derive(sqlx::FromRow)]
struct MemberRow {
    conversation_id: i64,
    username: String,
    role: String,
    last_read_id: i64,
    shows_receipts: bool,
    avatar: Option<i64>,
    about: Option<String>,
}

impl Db {
    /// The one direct conversation between two people, created on first use.
    pub async fn direct_conversation(&self, a: i64, b: i64) -> sqlx::Result<i64> {
        let mut tx = self.pool.begin().await?;
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO conversations (kind, direct_low, direct_high)
             VALUES ('direct', LEAST($1::BIGINT, $2::BIGINT), GREATEST($1::BIGINT, $2::BIGINT))
             ON CONFLICT (direct_low, direct_high) DO UPDATE SET kind = 'direct'
             RETURNING id",
        )
        .bind(a)
        .bind(b)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO conversation_members (conversation_id, user_id)
             VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .bind(a)
        .bind(b)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(id)
    }

    pub async fn create_group(
        &self,
        owner: i64,
        title: &str,
        members: &[i64],
    ) -> sqlx::Result<i64> {
        let mut tx = self.pool.begin().await?;
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO conversations (kind, title) VALUES ('group', $1) RETURNING id",
        )
        .bind(title)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ($1, $2, 'owner')",
        )
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO conversation_members (conversation_id, user_id)
             SELECT $1, unnest($2::BIGINT[]) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .bind(members)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(id)
    }

    pub async fn membership(
        &self,
        conversation_id: i64,
        user_id: i64,
    ) -> sqlx::Result<Option<Membership>> {
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT c.kind, cm.role FROM conversation_members cm
             JOIN conversations c ON c.id = cm.conversation_id
             WHERE cm.conversation_id = $1 AND cm.user_id = $2",
        )
        .bind(conversation_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(k, r)| Membership {
            kind: kind(&k),
            role: role(&r),
        }))
    }

    pub async fn member_ids(&self, conversation_id: i64) -> sqlx::Result<Vec<i64>> {
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conversation_id)
            .fetch_all(&self.pool)
            .await
    }

    pub async fn add_member(&self, conversation_id: i64, user_id: i64) -> sqlx::Result<bool> {
        let added = sqlx::query(
            "INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING",
        )
        .bind(conversation_id)
        .bind(user_id)
        .execute(&self.pool)
        .await?;
        Ok(added.rows_affected() == 1)
    }

    /// Removes a member. If the owner leaves, the longest-standing member takes
    /// over; if nobody is left, the conversation is deleted.
    pub async fn remove_member(&self, conversation_id: i64, user_id: i64) -> sqlx::Result<bool> {
        let mut tx = self.pool.begin().await?;
        let removed: Option<String> = sqlx::query_scalar(
            "DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2
             RETURNING role",
        )
        .bind(conversation_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(removed_role) = removed else {
            return Ok(false);
        };
        let left: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM conversation_members WHERE conversation_id = $1",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
        if left == 0 {
            sqlx::query("DELETE FROM conversations WHERE id = $1")
                .bind(conversation_id)
                .execute(&mut *tx)
                .await?;
        } else if removed_role == "owner" {
            sqlx::query(
                "UPDATE conversation_members SET role = 'owner'
                 WHERE conversation_id = $1 AND user_id = (
                     SELECT user_id FROM conversation_members WHERE conversation_id = $1
                     ORDER BY joined_at, user_id LIMIT 1)",
            )
            .bind(conversation_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(true)
    }

    pub async fn rename_group(&self, conversation_id: i64, title: &str) -> sqlx::Result<()> {
        sqlx::query("UPDATE conversations SET title = $2 WHERE id = $1 AND kind = 'group'")
            .bind(conversation_id)
            .bind(title)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The direct chat between two people, if there is one.
    pub async fn direct_between(&self, a: i64, b: i64) -> sqlx::Result<Option<i64>> {
        sqlx::query_scalar(
            "SELECT id FROM conversations
             WHERE kind = 'direct' AND direct_low = LEAST($1::BIGINT, $2::BIGINT)
               AND direct_high = GREATEST($1::BIGINT, $2::BIGINT)",
        )
        .bind(a)
        .bind(b)
        .fetch_optional(&self.pool)
        .await
    }

    /// Deletes a conversation and everything in it (messages, files, polls...).
    pub async fn delete_conversation(&self, id: i64) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM conversations WHERE id = $1")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Direct chats whose two people are no longer contacts.
    pub async fn chats_without_contact(&self) -> sqlx::Result<Vec<i64>> {
        sqlx::query_scalar(
            "SELECT c.id FROM conversations c
             WHERE c.kind = 'direct' AND NOT EXISTS (
                 SELECT 1 FROM contacts k
                 WHERE LEAST(k.requester_id, k.addressee_id) = c.direct_low
                   AND GREATEST(k.requester_id, k.addressee_id) = c.direct_high
                   AND k.status = 'accepted')",
        )
        .fetch_all(&self.pool)
        .await
    }

    /// Sets `user_id`'s own colour for a chat (None: automatic).
    pub async fn set_chat_color(
        &self,
        conversation_id: i64,
        user_id: i64,
        color: Option<&str>,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE conversation_members SET color = $3 WHERE conversation_id = $1 AND user_id = $2",
        )
        .bind(conversation_id)
        .bind(user_id)
        .bind(color)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// `user`'s conversations (or just `only`), newest activity first, each with
    /// members, last message and unread count.
    pub async fn conversations(
        &self,
        user: &User,
        only: Option<i64>,
    ) -> sqlx::Result<Vec<Conversation>> {
        let rows: Vec<SummaryRow> = sqlx::query_as(
            "SELECT c.id, c.kind, c.title, c.fade_after_secs, fb.username AS fade_set_by, me.color,
                    c.description,
                    (extract(epoch FROM c.avatar_at) * 1000)::BIGINT AS avatar,
                    (extract(epoch FROM c.created_at) * 1000)::BIGINT AS created_at,
                    (SELECT MAX(id) FROM messages WHERE conversation_id = c.id) AS last_id,
                    (SELECT count(*) FROM messages x
                     WHERE x.conversation_id = c.id AND x.sender_id <> $1
                       AND x.deleted_at IS NULL AND x.id > me.last_read_id) AS unread,
                    (SELECT count(*) FROM message_mentions mm JOIN messages x ON x.id = mm.message_id
                     WHERE mm.user_id = $1 AND x.conversation_id = c.id
                       AND x.deleted_at IS NULL AND x.id > me.last_read_id) AS unread_mentions
             FROM conversation_members me
             JOIN conversations c ON c.id = me.conversation_id
             LEFT JOIN users fb ON fb.id = c.fade_set_by
             WHERE me.user_id = $1 AND ($2::BIGINT IS NULL OR c.id = $2)",
        )
        .bind(user.id)
        .bind(only)
        .fetch_all(&self.pool)
        .await?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }

        let ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
        let member_rows: Vec<MemberRow> = sqlx::query_as(
            "SELECT cm.conversation_id, u.username, cm.role, cm.last_read_id,
                    u.show_read_receipts AS shows_receipts,
                    (extract(epoch FROM u.avatar_at) * 1000)::BIGINT AS avatar, u.about
             FROM conversation_members cm JOIN users u ON u.id = cm.user_id
             WHERE cm.conversation_id = ANY($1)
             ORDER BY cm.joined_at, lower(u.username)",
        )
        .bind(&ids)
        .fetch_all(&self.pool)
        .await?;
        // Others' read positions are only shown when both share read receipts.
        let viewer_shares = self.read_receipts(user.id).await?;
        let mut members: HashMap<i64, Vec<Member>> = HashMap::new();
        for m in member_rows {
            let is_viewer = m.username == user.username;
            let shares = is_viewer || (viewer_shares && m.shows_receipts);
            members.entry(m.conversation_id).or_default().push(Member {
                username: m.username,
                role: role(&m.role),
                last_read_id: if shares { m.last_read_id } else { 0 },
                shares_receipts: shares,
                avatar: m.avatar,
                about: m.about,
            });
        }

        let pin_rows: Vec<(i64, i64, String, String)> = sqlx::query_as(
            "SELECT m.conversation_id, m.id, s.username, left(m.body, 160)
             FROM messages m JOIN users s ON s.id = m.sender_id
             WHERE m.conversation_id = ANY($1) AND m.pinned_at IS NOT NULL
             ORDER BY m.pinned_at DESC",
        )
        .bind(&ids)
        .fetch_all(&self.pool)
        .await?;
        let mut pins: HashMap<i64, Vec<ReplyPreview>> = HashMap::new();
        for (conversation_id, id, from, body) in pin_rows {
            pins.entry(conversation_id).or_default().push(ReplyPreview {
                id,
                from,
                body,
                deleted: false,
            });
        }

        let last_ids: Vec<i64> = rows.iter().filter_map(|r| r.last_id).collect();
        let last_rows: Vec<MessageRow> = sqlx::query_as(&format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages m {MESSAGE_JOINS} WHERE m.id = ANY($1)"
        ))
        .bind(&last_ids)
        .fetch_all(&self.pool)
        .await?;
        let mut last_messages: Vec<Message> = last_rows.into_iter().map(Message::from).collect();
        self.decorate(&mut last_messages).await?;
        let mut last: HashMap<i64, Message> =
            last_messages.into_iter().map(|m| (m.id, m)).collect();

        let mut list: Vec<Conversation> = rows
            .into_iter()
            .map(|row| Conversation {
                id: row.id,
                kind: kind(&row.kind),
                title: row.title,
                members: members.remove(&row.id).unwrap_or_default(),
                last_message: row.last_id.and_then(|id| last.remove(&id)),
                unread: row.unread,
                unread_mentions: row.unread_mentions,
                avatar: row.avatar,
                color: row.color,
                description: row.description,
                pinned: pins.remove(&row.id).unwrap_or_default(),
                created_at: row.created_at,
                fade_after_secs: row.fade_after_secs,
                fade_set_by: row.fade_set_by,
            })
            .collect();
        list.sort_by_key(|c| {
            std::cmp::Reverse(c.last_message.as_ref().map_or(c.created_at, |m| m.sent_at))
        });
        Ok(list)
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    #[sqlx::test]
    async fn chats_without_a_contact_are_found_and_deleted(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b, c) = (
            user(&db, "a1").await,
            user(&db, "b1").await,
            user(&db, "c1").await,
        );
        db.put_contact(a.id, b.id, "accepted", None).await.unwrap();
        let ab = db.direct_conversation(a.id, b.id).await.unwrap();
        let ac = db.direct_conversation(a.id, c.id).await.unwrap();
        db.insert_message(ac, &a, "hello", None, &[]).await.unwrap();
        assert_eq!(db.chats_without_contact().await.unwrap(), [ac]);
        assert_eq!(db.direct_between(c.id, a.id).await.unwrap(), Some(ac));
        db.delete_conversation(ac).await.unwrap();
        assert!(db.chats_without_contact().await.unwrap().is_empty());
        assert_eq!(db.direct_between(a.id, b.id).await.unwrap(), Some(ab));
    }

    #[sqlx::test]
    async fn direct_conversation_is_shared_by_the_pair(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        let first = db.direct_conversation(a.id, b.id).await.unwrap();
        assert_eq!(db.direct_conversation(b.id, a.id).await.unwrap(), first);
        assert_eq!(db.member_ids(first).await.unwrap().len(), 2);
    }

    #[sqlx::test]
    async fn groups_hand_over_ownership_and_vanish_when_empty(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b, c) = (
            user(&db, "a1").await,
            user(&db, "b1").await,
            user(&db, "c1").await,
        );
        let g = db.create_group(a.id, "trip", &[b.id, c.id]).await.unwrap();
        db.insert_message(g, &b, "hi all", None, &[])
            .await
            .unwrap()
            .unwrap();

        let for_c = db.conversations(&c, None).await.unwrap();
        assert_eq!(for_c[0].members.len(), 3);
        assert_eq!(for_c[0].unread, 1);

        assert!(db.remove_member(g, a.id).await.unwrap());
        assert_eq!(
            db.membership(g, b.id).await.unwrap().unwrap().role,
            Role::Owner
        );
        db.remove_member(g, b.id).await.unwrap();
        db.remove_member(g, c.id).await.unwrap();
        assert!(db.conversations(&c, Some(g)).await.unwrap().is_empty());
    }
}
