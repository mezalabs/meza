package main

import (
	"testing"
	"time"
)

func TestRedirectMaxAge(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		left time.Duration
		want int
	}{
		{time.Hour, 55 * 60},
		{30 * time.Minute, 25 * 60},
		{4 * time.Minute, 0},
		{-time.Minute, 0},
	}
	for _, c := range cases {
		if got := redirectMaxAge(now.Add(c.left), now); got != c.want {
			t.Errorf("redirectMaxAge(%v left) = %d, want %d", c.left, got, c.want)
		}
	}
}
