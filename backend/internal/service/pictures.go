package service

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"strings"
	"time"
	"unicode/utf8"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"kept/internal/db"
	"kept/internal/proto"
)

// Profile pictures for people and groups. Uploads become a small square JPEG
// for lists and a larger one for full screen; the original is never kept.

const (
	picturesPerHour = 20
	avatarSide      = 256
	avatarLargeSide = 1080
	// Images larger than this many pixels are refused before decoding
	// (a tiny file can expand to a huge image).
	maxPixels = 60_000_000
	maxSide   = 16_000
	// Longest "about" line and group description.
	maxAbout       = 140
	maxDescription = 300
)

// decodes limits how many pictures are decoded at once, so a burst waits
// its turn instead of running the server out of memory.
var decodes = make(chan struct{}, 2)

// AvatarPictures makes the small and large square JPEGs, turned upright
// using the photo's orientation tag; nil if it is not a JPEG, PNG, GIF or WebP.
func AvatarPictures(data []byte) *db.Pictures {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > maxSide || cfg.Height > maxSide ||
		cfg.Width*cfg.Height > maxPixels {
		return nil
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil
	}
	if format == "jpeg" {
		img = orient(img, jpegOrientation(data))
	}
	b := img.Bounds()
	side := min(b.Dx(), b.Dy())
	x0, y0 := b.Min.X+(b.Dx()-side)/2, b.Min.Y+(b.Dy()-side)/2
	square := image.Rect(x0, y0, x0+side, y0+side)
	encode := func(target, quality int) []byte {
		target = min(target, side)
		out := image.NewRGBA(image.Rect(0, 0, target, target))
		// JPEG has no transparency, so see-through pixels are painted on white.
		draw.Draw(out, out.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
		xdraw.CatmullRom.Scale(out, out.Bounds(), img, square, draw.Over, nil)
		var buf bytes.Buffer
		if jpeg.Encode(&buf, out, &jpeg.Options{Quality: quality}) != nil {
			return nil
		}
		return buf.Bytes()
	}
	small, large := encode(avatarSide, 85), encode(avatarLargeSide, 86)
	if small == nil || large == nil {
		return nil
	}
	return &db.Pictures{Small: small, Large: large}
}

// jpegOrientation reads the EXIF orientation tag (1 to 8; 1 if there is none).
func jpegOrientation(data []byte) int {
	for i := 2; i+4 <= len(data) && data[0] == 0xFF && data[1] == 0xD8; {
		if data[i] != 0xFF {
			return 1
		}
		marker := data[i+1]
		size := int(binary.BigEndian.Uint16(data[i+2:]))
		if marker == 0xDA || size < 2 || i+2+size > len(data) {
			return 1
		}
		seg := data[i+4 : i+2+size]
		if marker == 0xE1 && len(seg) > 14 && string(seg[:6]) == "Exif\x00\x00" {
			return exifOrientation(seg[6:])
		}
		i += 2 + size
	}
	return 1
}

func exifOrientation(tiff []byte) int {
	if len(tiff) < 8 {
		return 1
	}
	var order binary.ByteOrder
	switch string(tiff[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 1
	}
	ifd := int(order.Uint32(tiff[4:]))
	if ifd+2 > len(tiff) {
		return 1
	}
	entries := int(order.Uint16(tiff[ifd:]))
	for e := 0; e < entries; e++ {
		at := ifd + 2 + e*12
		if at+12 > len(tiff) {
			return 1
		}
		if order.Uint16(tiff[at:]) == 0x0112 {
			if v := int(order.Uint16(tiff[at+8:])); v >= 1 && v <= 8 {
				return v
			}
			return 1
		}
	}
	return 1
}

// orient turns an image upright for its EXIF orientation.
func orient(src image.Image, o int) image.Image {
	if o <= 1 || o > 8 {
		return src
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	sideways := o >= 5
	dw, dh := w, h
	if sideways {
		dw, dh = h, w
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			var dx, dy int
			switch o {
			case 2: // mirrored
				dx, dy = w-1-x, y
			case 3: // upside down
				dx, dy = w-1-x, h-1-y
			case 4: // upside down, mirrored
				dx, dy = x, h-1-y
			case 5: // transposed
				dx, dy = y, x
			case 6: // turned right
				dx, dy = h-1-y, x
			case 7: // transversed
				dx, dy = h-1-y, w-1-x
			case 8: // turned left
				dx, dy = y, w-1-x
			}
			dst.Set(dx, dy, src.At(b.Min.X+x, b.Min.Y+y))
		}
	}
	return dst
}

// processPicture makes the stored pictures from an upload.
func (s *Service) processPicture(me db.User, data []byte) (*db.Pictures, error) {
	if len(data) > proto.MaxAvatarUploadBytes {
		return nil, BadRequest("that picture is too large (10 MB at most)")
	}
	if !s.Limiter.Hit("avatar:"+itoa(me.ID), picturesPerHour, time.Hour) {
		return nil, ErrTooManyRequests
	}
	decodes <- struct{}{}
	defer func() { <-decodes }()
	p := AvatarPictures(data)
	if p == nil {
		return nil, BadRequest("use a JPEG, PNG, GIF or WebP picture")
	}
	return p, nil
}

// spread: everyone who shows my picture refreshes: contacts and the people in my chats.
func (s *Service) spread(ctx context.Context, me db.User) error {
	contacts, err := s.DB.ContactIDs(ctx, me.ID)
	if err != nil {
		return err
	}
	for _, c := range contacts {
		s.Hub.Send(c, proto.EvContactsChanged())
	}
	s.Hub.Send(me.ID, proto.EvContactsChanged())
	ids, err := s.DB.ConversationIDs(ctx, me.ID)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.Announce(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

// SetMyPicture sets my picture, or with nil removes it.
func (s *Service) SetMyPicture(ctx context.Context, me db.User, data []byte) error {
	var p *db.Pictures
	if data != nil {
		var err error
		if p, err = s.processPicture(me, data); err != nil {
			return err
		}
	}
	if _, err := s.DB.SetUserAvatar(ctx, me.ID, p); err != nil {
		return err
	}
	return s.spread(ctx, me)
}

// SetGroupPicture: the group owner sets the group's picture, like its name.
func (s *Service) SetGroupPicture(ctx context.Context, me db.User, conversationID int64, data []byte) error {
	m, err := s.Membership(ctx, me, conversationID)
	if err != nil {
		return err
	}
	if m.Kind != proto.KindGroup {
		return BadRequest("only groups have their own picture")
	}
	if m.Role != proto.RoleOwner {
		return Forbidden("only the group owner can change its picture")
	}
	var p *db.Pictures
	if data != nil {
		if p, err = s.processPicture(me, data); err != nil {
			return err
		}
	}
	if err := s.DB.SetGroupAvatar(ctx, conversationID, p); err != nil {
		return err
	}
	return s.Announce(ctx, conversationID)
}

func errNoPicture() error { return NotFound("no picture") }

// UserPicture: someone's picture, if me may see it; otherwise the same "no picture".
func (s *Service) UserPicture(ctx context.Context, me db.User, username string, large bool) (db.AvatarImage, error) {
	owner, err := s.DB.UserByName(ctx, username)
	if err != nil {
		return db.AvatarImage{}, err
	}
	if owner == nil {
		return db.AvatarImage{}, errNoPicture()
	}
	if ok, err := s.DB.CanSeeAvatar(ctx, me.ID, owner.ID); err != nil {
		return db.AvatarImage{}, err
	} else if !ok {
		return db.AvatarImage{}, errNoPicture()
	}
	img, err := s.DB.UserAvatar(ctx, owner.ID, large)
	if err != nil {
		return db.AvatarImage{}, err
	}
	if img == nil {
		return db.AvatarImage{}, errNoPicture()
	}
	return *img, nil
}

func (s *Service) GroupPicture(ctx context.Context, me db.User, conversationID int64, large bool) (db.AvatarImage, error) {
	if _, err := s.Membership(ctx, me, conversationID); err != nil {
		return db.AvatarImage{}, errNoPicture()
	}
	img, err := s.DB.GroupAvatar(ctx, conversationID, large)
	if err != nil {
		return db.AvatarImage{}, err
	}
	if img == nil {
		return db.AvatarImage{}, errNoPicture()
	}
	return *img, nil
}

// tidy collapses spaces; blank means none.
func tidy(text string, max int, what string) (*string, error) {
	t := strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(t) > max {
		return nil, BadRequest("%s is longer than %d characters", what, max)
	}
	if t == "" {
		return nil, nil
	}
	return &t, nil
}

// SetAbout: a short line about me, shown with my picture to people who can see it.
func (s *Service) SetAbout(ctx context.Context, me db.User, about string) error {
	a, err := tidy(about, maxAbout, "your about line")
	if err != nil {
		return err
	}
	if err := s.DB.SetAbout(ctx, me.ID, a); err != nil {
		return err
	}
	return s.spread(ctx, me)
}

// SetDescription: the group owner describes the group, like its name.
func (s *Service) SetDescription(ctx context.Context, me db.User, conversationID int64, text string) error {
	m, err := s.Membership(ctx, me, conversationID)
	if err != nil {
		return err
	}
	if m.Kind != proto.KindGroup || m.Role != proto.RoleOwner {
		return Forbidden("only the group owner can change its description")
	}
	d, err := tidy(text, maxDescription, "the description")
	if err != nil {
		return err
	}
	if err := s.DB.SetDescription(ctx, conversationID, d); err != nil {
		return err
	}
	return s.Announce(ctx, conversationID)
}
