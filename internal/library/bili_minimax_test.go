package library

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/yetone/magpie/internal/edit"
	"github.com/yetone/magpie/internal/gateway"
)

// TestBiliMiniMaxCodeLane switches MiniMax Code through magpie's real bili
// lane against an isolated config, with bili's start stubbed. Grok, another
// URL lane, keeps that start alive while it stays on; the last lane off
// stops it.
func TestBiliMiniMaxCodeLane(t *testing.T) {
	h := sandbox(t)
	holdCLI(t, h, "grok")
	path := filepath.Join(h, ".minimax", "config.yaml")
	gw := gateway.URL()
	slot := "custom_provider.magpie.options.baseURL"
	write(t, path, "# notes\ndefaultModel: custom_provider:magpie/fake~m1\ncustom_provider:\n  magpie:\n    name: magpie\n    kind: custom\n    enabled: true\n    api: anthropic-messages\n    options:\n      apiKey: magpie\n      baseURL: "+gw+"\n      authMode: api-key\n  work:\n    name: work\n    kind: custom\n    enabled: true\n    options:\n      apiKey: sk-mine\n      baseURL: https://llm.example.test/v1\n")
	grokPath := filepath.Join(h, ".grok", "config.toml")
	grokGW := gw + "/v1"
	write(t, grokPath, "[models]\ndefault = \"magpie/fake/m1\"\n\n[model.\"magpie/fake/m1\"]\nmodel = \"fake/m1\"\nbase_url = \""+grokGW+"\"\napi_key = \"magpie\"\n\n[model.mine]\nbase_url = \"https://mine.example/v1\"\n")

	wasPath := biliPath
	serving, served, stopped := false, 0, 0
	was := []any{biliServe, biliStop, biliServing}
	t.Cleanup(func() {
		biliPath = wasPath
		biliServe = was[0].(func(string) error)
		biliStop = was[1].(func())
		biliServing = was[2].(func() bool)
		forgetBiliLanes()
	})
	forgetBiliLanes()
	biliPath = func() string { return filepath.Join(h, "no-bili-here", "bili.exe") }
	biliServe = func(string) error { served++; serving = true; return nil }
	biliStop = func() { stopped++; serving = false }
	biliServing = func() bool { return serving }

	row := func(v *BiliView) *BiliAgent {
		t.Helper()
		for i := range v.Agents {
			if v.Agents[i].ID == "minimax-code" {
				return &v.Agents[i]
			}
		}
		t.Fatalf("MiniMax Code not offered by the Library: %+v", v.Agents)
		return nil
	}
	check := func(v *BiliView, wantBase string, wantOn bool) {
		t.Helper()
		if got, _ := edit.GetYAML(path, slot); got != wantBase {
			t.Fatalf("baseURL %q, want %q", got, wantBase)
		}
		if got := row(v).On; got != wantOn {
			t.Fatalf("Library row on %v, want %v (baseURL %q)", got, wantOn, wantBase)
		}
		if strings.Count(wantBase, biliPrefix) > 1 {
			t.Fatalf("nested bili prefix left: %q", wantBase)
		}
		if got, _ := edit.GetYAML(path, "custom_provider.work.options.baseURL"); got != "https://llm.example.test/v1" {
			t.Fatalf("another provider moved to %q", got)
		}
		if got, _ := edit.GetYAML(path, "custom_provider.magpie.options.apiKey"); got != "magpie" {
			t.Fatalf("magpie's key changed to %q", got)
		}
	}

	// MiniMax Code, with no mcode CLI here, is still offered and shown off
	v := ReadBili()
	first := row(v)
	if first.On || first.NoLane || first.WSL != "" {
		t.Fatalf("MiniMax Code row before switch: %+v", *first)
	}
	if got, _ := edit.GetYAML(path, slot); got != gw {
		t.Fatalf("fixture baseURL %q", got)
	}

	// on: the stubbed bili start runs and MiniMax Code's provider gets the lane
	v, err := SetBili("minimax-code", true)
	if err != nil {
		t.Fatalf("enable: %v", err)
	}
	if served != 1 || stopped != 0 || !serving {
		t.Fatalf("after enable: served %d, stopped %d, serving %v", served, stopped, serving)
	}
	if len(v.Restart) != 1 || v.Restart[0] != "minimax-code" || v.Backup == "" {
		t.Fatalf("restart %v, backup %q", v.Restart, v.Backup)
	}
	check(v, biliPrefix+gw, true)

	// enabling again stays one layer
	v, err = SetBili("minimax-code", true)
	if err != nil {
		t.Fatal(err)
	}
	check(v, biliPrefix+gw, true)

	// an older nested lane reads as on and is made one layer
	if err := edit.SetYAML(path, edit.KV{Path: slot, Value: biliPrefix + biliPrefix + gw}); err != nil {
		t.Fatal(err)
	}
	v = ReadBili()
	if !row(v).On {
		t.Fatal("nested lane read as off")
	}
	v, err = SetBili("minimax-code", true)
	if err != nil {
		t.Fatal(err)
	}
	check(v, biliPrefix+gw, true)

	// disabling twice is safe and restores the gateway
	for range 2 {
		v, err = SetBili("minimax-code", false)
		if err != nil {
			t.Fatalf("disable: %v", err)
		}
		check(v, gw, false)
	}

	// reopening reads the gateway; enabling again is still one layer
	v, err = SetBili("minimax-code", true)
	if err != nil {
		t.Fatal(err)
	}
	check(ReadBili(), biliPrefix+gw, true)
	v, err = SetBili("minimax-code", false)
	if err != nil {
		t.Fatal(err)
	}
	check(v, gw, false)

	// another agent on the lane keeps bili start alive; only the last one off
	// stops it
	served, stopped = 0, 0
	serving = false
	if _, err := SetBili("minimax-code", true); err != nil {
		t.Fatalf("enable MiniMax Code: %v", err)
	}
	if _, err := SetBili("grok", true); err != nil {
		t.Fatalf("enable Grok: %v", err)
	}
	if !serving || served < 1 {
		t.Fatalf("bili not started: served %d, serving %v", served, serving)
	}
	if on, ok := biliOnFor(t)["grok"]; !ok || !on {
		t.Fatalf("Grok offered %v, on %v", ok, on)
	}
	if _, err := SetBili("minimax-code", false); err != nil {
		t.Fatalf("disable MiniMax Code: %v", err)
	}
	if stopped != 0 || !serving {
		t.Fatalf("bili stopped while Grok still on the lane: stopped %d, serving %v", stopped, serving)
	}
	if got, _ := edit.GetYAML(path, slot); got != gw {
		t.Fatalf("MiniMax Code baseURL %q after disable, want %q", got, gw)
	}
	if on, _ := biliOnFor(t)["grok"]; !on {
		t.Fatal("Grok left the lane when MiniMax Code turned off")
	}
	if _, err := SetBili("grok", false); err != nil {
		t.Fatalf("disable Grok: %v", err)
	}
	if stopped != 1 || serving {
		t.Fatalf("closing the last lane: stopped %d, serving %v, want one stop", stopped, serving)
	}
	if on, _ := biliOnFor(t)["grok"]; on {
		t.Fatal("Grok still on the lane after disable")
	}
}
