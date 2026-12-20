package main

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/mezalabs/meza/internal/imageproxy"
)

// Webhook senders name images (avatar_url, embed author.icon_url) on any
// https host. Readers' clients must not load them from there: that would tell
// the host who reads the channel, and when. Readers get a signed path on
// Meza's media service instead, which fetches the image for them (see
// cmd/media/external_image.go).

// readerImageURL returns what readers are given for an image URL: paths on
// Meza's media service as they are, a signed path for an external URL, and ""
// (no image) for one that can't be signed.
func (s *chatService) readerImageURL(raw string) string {
	if strings.HasPrefix(raw, imageproxy.PathPrefix) || webhookMediaPathPattern.MatchString(raw) {
		return raw
	}
	if validateExternalURL(raw) != nil {
		return ""
	}
	return s.imageSigner.Path(raw)
}

// proxyWebhookImages replaces every image URL in c with its readerImageURL
// and reports whether any changed.
func (s *chatService) proxyWebhookImages(c *webhookMessageContent) bool {
	changed := false
	replace := func(u *string) {
		if v := s.readerImageURL(*u); v != *u {
			*u, changed = v, true
		}
	}
	replace(&c.AvatarURL)
	for i := range c.Embeds {
		if a := c.Embeds[i].Author; a != nil {
			replace(&a.IconURL)
		}
	}
	return changed
}

// webhookContentForReaders returns a stored webhook message's content with no
// external image URL in it. Messages are signed when posted; this covers the
// ones stored before that, or while no secret was set.
func (s *chatService) webhookContentForReaders(stored []byte) []byte {
	if !bytes.Contains(stored, []byte(`"avatar_url"`)) && !bytes.Contains(stored, []byte(`"icon_url"`)) {
		return stored
	}
	var c webhookMessageContent
	if err := json.Unmarshal(stored, &c); err != nil || !s.proxyWebhookImages(&c) {
		return stored
	}
	out, err := json.Marshal(c)
	if err != nil {
		return stored
	}
	return out
}
