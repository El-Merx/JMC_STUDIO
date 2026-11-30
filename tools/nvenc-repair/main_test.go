package main

import "testing"

func TestVerify(t *testing.T) {
	for _, x := range []struct {
		s  string
		ok bool
	}{{`{"streams":[{"codec_name":"h264","codec_type":"video","width":320,"height":240,"nb_read_frames":"30"}]}`, true}, {`{"streams":[{"codec_name":"h264","codec_type":"video","width":320,"height":240,"nb_read_frames":"0"}]}`, false}, {`{"streams":[]}`, false}, {`bad`, false}} {
		if (verify([]byte(x.s)) == nil) != x.ok {
			t.Fatal(x.s)
		}
	}
}

func TestBadCodec(t *testing.T) {
	if verify([]byte(`{"streams":[{"codec_name":"hevc","codec_type":"video","width":320,"height":240,"nb_read_frames":"30"}]}`)) == nil {
		t.Fatal("accepted wrong codec")
	}
}
