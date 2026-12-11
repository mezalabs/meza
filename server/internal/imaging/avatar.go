package imaging

import (
	"fmt"

	"github.com/davidbyttow/govips/v2/vips"
)

// maxAvatarSourceDimension bounds a fetched avatar before it is decoded in
// full. GitHub serves at most a few hundred pixels.
const maxAvatarSourceDimension = 2048

// SquareAvatar re-encodes a PNG, JPEG, GIF (first frame) or WebP image as a
// size×size WebP, centre-cropped, without metadata. Any other format, or an
// image larger than maxAvatarSourceDimension on a side, is rejected.
func SquareAvatar(data []byte, size int) ([]byte, error) {
	img, err := vips.NewImageFromBuffer(data)
	if err != nil {
		return nil, fmt.Errorf("load avatar: %w", err)
	}
	defer img.Close()

	switch img.OriginalFormat() {
	case vips.ImageTypePNG, vips.ImageTypeJPEG, vips.ImageTypeGIF, vips.ImageTypeWEBP:
	default:
		return nil, fmt.Errorf("avatar format %v not allowed", img.OriginalFormat())
	}
	if img.Width() > maxAvatarSourceDimension || img.Height() > maxAvatarSourceDimension {
		return nil, fmt.Errorf("avatar dimensions %dx%d exceed %d", img.Width(), img.Height(), maxAvatarSourceDimension)
	}

	if err := img.AutoRotate(); err != nil {
		return nil, fmt.Errorf("avatar auto-rotate: %w", err)
	}
	if err := img.Thumbnail(size, size, vips.InterestingCentre); err != nil {
		return nil, fmt.Errorf("avatar resize: %w", err)
	}
	out, _, err := img.ExportWebp(&vips.WebpExportParams{Quality: 85, StripMetadata: true})
	if err != nil {
		return nil, fmt.Errorf("export avatar webp: %w", err)
	}
	return out, nil
}
