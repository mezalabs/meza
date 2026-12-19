package main

import (
	"encoding/binary"
	"errors"
	"time"
)

// maxSoundboardDuration caps a soundboard clip. The client clips and encodes
// to WAV before uploading; the server checks the length it declares.
const maxSoundboardDuration = 5 * time.Second

// wavDuration reads a RIFF/WAVE file's chunks and returns how long its audio
// is. It accepts only uncompressed PCM (format 1) or IEEE float (format 3)
// with 1 or 2 channels, so the length follows from the data size alone.
func wavDuration(data []byte) (time.Duration, error) {
	if len(data) < 12 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WAVE" {
		return 0, errors.New("not a WAV file")
	}
	var byteRate uint32
	var blockAlign uint16
	for off := 12; off+8 <= len(data); {
		id := string(data[off : off+4])
		size := binary.LittleEndian.Uint32(data[off+4 : off+8])
		body := off + 8
		if uint64(body)+uint64(size) > uint64(len(data)) {
			return 0, errors.New("WAV chunk runs past the end of the file")
		}
		switch id {
		case "fmt ":
			if size < 16 {
				return 0, errors.New("WAV fmt chunk too short")
			}
			format := binary.LittleEndian.Uint16(data[body:])
			channels := binary.LittleEndian.Uint16(data[body+2:])
			rate := binary.LittleEndian.Uint32(data[body+4:])
			byteRate = binary.LittleEndian.Uint32(data[body+8:])
			blockAlign = binary.LittleEndian.Uint16(data[body+12:])
			bits := binary.LittleEndian.Uint16(data[body+14:])
			if (format != 1 && format != 3) || channels < 1 || channels > 2 ||
				rate < 8000 || rate > 96000 || bits%8 != 0 || bits == 0 ||
				blockAlign != channels*(bits/8) || byteRate != rate*uint32(blockAlign) {
				return 0, errors.New("unsupported WAV format")
			}
		case "data":
			if byteRate == 0 {
				return 0, errors.New("WAV data before fmt")
			}
			return time.Duration(uint64(size) * uint64(time.Second) / uint64(byteRate)), nil
		}
		off = body + int(size) + int(size&1) // chunks are word-aligned
	}
	return 0, errors.New("WAV file has no data chunk")
}
