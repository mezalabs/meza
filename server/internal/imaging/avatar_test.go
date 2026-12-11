package imaging

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"testing"

	"github.com/davidbyttow/govips/v2/vips"
)

func TestMain(m *testing.M) {
	vips.LoggingSettings(nil, vips.LogLevelError)
	vips.Startup(&vips.Config{ConcurrencyLevel: 1})
	code := m.Run()
	vips.Shutdown()
	os.Exit(code)
}

func encodePNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for x := range w {
		img.Set(x, h/2, color.RGBA{R: 200, A: 255})
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestSquareAvatar(t *testing.T) {
	out, err := SquareAvatar(encodePNG(t, 300, 200), 96)
	if err != nil {
		t.Fatal(err)
	}
	img, err := vips.NewImageFromBuffer(out)
	if err != nil {
		t.Fatal(err)
	}
	defer img.Close()
	if img.Format() != vips.ImageTypeWEBP || img.Width() != 96 || img.Height() != 96 {
		t.Fatalf("got %v %dx%d, want a 96x96 WebP", img.Format(), img.Width(), img.Height())
	}
}

func TestSquareAvatarRejects(t *testing.T) {
	cases := map[string][]byte{
		"svg":       []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`),
		"not image": []byte("hello"),
		"too large": encodePNG(t, maxAvatarSourceDimension+1, 4),
	}
	for name, data := range cases {
		if _, err := SquareAvatar(data, 96); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
