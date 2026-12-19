package main

import (
	"math"
	"testing"
)

func TestValidSoundEmoji(t *testing.T) {
	for _, ok := range []string{"", "🔊", "👍🏽", "👨‍👩‍👧‍👦", "<:party:01HZX3>", "<a:dance:01HZX3>"} {
		if !validSoundEmoji(ok) {
			t.Errorf("validSoundEmoji(%q) = false, want true", ok)
		}
	}
	for _, bad := range []string{"<script>", " 🔊", "<:x:>", "a very long piece of text here", "\xff"} {
		if validSoundEmoji(bad) {
			t.Errorf("validSoundEmoji(%q) = true, want false", bad)
		}
	}
}

func TestValidSoundVolume(t *testing.T) {
	for _, v := range []float32{0.05, 0.5, 1} {
		if !validSoundVolume(v) {
			t.Errorf("validSoundVolume(%v) = false", v)
		}
	}
	for _, v := range []float32{0, -0.1, 1.01, float32(math.NaN()), float32(math.Inf(1))} {
		if validSoundVolume(v) {
			t.Errorf("validSoundVolume(%v) = true", v)
		}
	}
}
