package main

import (
	"encoding/binary"
	"testing"
	"time"
)

// pcmWAV builds a 16-bit PCM WAV of the given length.
func pcmWAV(rate uint32, channels uint16, samples int) []byte {
	block := channels * 2
	dataLen := uint32(samples) * uint32(block)
	b := make([]byte, 44+dataLen)
	copy(b[0:], "RIFF")
	binary.LittleEndian.PutUint32(b[4:], 36+dataLen)
	copy(b[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(b[16:], 16)
	binary.LittleEndian.PutUint16(b[20:], 1)
	binary.LittleEndian.PutUint16(b[22:], channels)
	binary.LittleEndian.PutUint32(b[24:], rate)
	binary.LittleEndian.PutUint32(b[28:], rate*uint32(block))
	binary.LittleEndian.PutUint16(b[32:], block)
	binary.LittleEndian.PutUint16(b[34:], 16)
	copy(b[36:], "data")
	binary.LittleEndian.PutUint32(b[40:], dataLen)
	return b
}

func TestWAVDuration(t *testing.T) {
	got, err := wavDuration(pcmWAV(48000, 2, 48000*5))
	if err != nil || got != 5*time.Second {
		t.Fatalf("5 s stereo: got %v, %v", got, err)
	}
	got, err = wavDuration(pcmWAV(44100, 1, 22050))
	if err != nil || got != 500*time.Millisecond {
		t.Fatalf("0.5 s mono: got %v, %v", got, err)
	}

	truncated := pcmWAV(48000, 1, 4800)
	if _, err := wavDuration(truncated[:len(truncated)-2]); err == nil {
		t.Error("a data chunk longer than the file should fail")
	}
	lying := pcmWAV(48000, 1, 4800)
	binary.LittleEndian.PutUint32(lying[28:], 1) // byte rate that would shrink the duration
	if _, err := wavDuration(lying); err == nil {
		t.Error("an inconsistent byte rate should fail")
	}
	surround := pcmWAV(48000, 1, 10)
	binary.LittleEndian.PutUint16(surround[22:], 6)
	if _, err := wavDuration(surround); err == nil {
		t.Error("more than 2 channels should fail")
	}
	if _, err := wavDuration([]byte("ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00")); err == nil {
		t.Error("an MP3 should fail")
	}
}
