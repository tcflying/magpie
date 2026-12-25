package agent

import (
	"os"
	"strings"
	"testing"

	"github.com/yetone/magpie/internal/edit"
	"github.com/yetone/magpie/internal/gateway"
	"github.com/yetone/magpie/internal/settings"
)

const testMiniMaxBiliPrefix = "http://127.0.0.1:8787/bili/"

func TestMiniMaxBiliThroughLane(t *testing.T) {
	home, path := miniMaxHome(t)
	a := miniMax(home)
	if err := a.Field("model").Set("magpie/think/deep"); err != nil {
		t.Fatal(err)
	}
	gw := gateway.URL()
	if got := MiniMaxURL(a); got != gw || MiniMaxBiliOn(a) {
		t.Fatalf("initial baseURL %q, bili on %v", got, MiniMaxBiliOn(a))
	}
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err != nil {
		t.Fatal(err)
	}
	check := func(want string, on bool) {
		t.Helper()
		if got := MiniMaxURL(a); got != want {
			t.Fatalf("baseURL %q, want %q", got, want)
		}
		if got := MiniMaxBiliOn(a); got != on {
			t.Fatalf("bili on %v, want %v (baseURL %q)", got, on, MiniMaxURL(a))
		}
		if want != "" && a.Check() != "" {
			t.Fatalf("check %q after baseURL %q", a.Check(), want)
		}
		c, raw := readMiniMax(t, path)
		mp := c.CustomProvider["magpie"]
		if mp.Options["apiKey"] != gateway.Token || mp.Options["authMode"] != "api-key" {
			t.Fatalf("magpie's key settings changed:\n%s", raw)
		}
		if c.CustomProvider["work"].Options["baseURL"] != "https://llm.example.test/v1" {
			t.Fatalf("another provider changed:\n%s", raw)
		}
	}
	check(testMiniMaxBiliPrefix+gw, true)

	// enabling again stays one layer
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err != nil {
		t.Fatal(err)
	}
	check(testMiniMaxBiliPrefix+gw, true)

	// two syncs keep the lane, the gateway's own key, and the model
	for range 2 {
		if err := a.Sync(); err != nil {
			t.Fatal(err)
		}
		check(testMiniMaxBiliPrefix+gw, true)
	}

	// model A, B, A really switches each time and keeps the lane
	f := a.Field("model")
	for _, step := range []struct{ pick, want, model string }{
		{"magpie/think/v1.5-flash", "magpie/think/v1.5-flash", "custom_provider:magpie/think~v1.5-flash"},
		{"magpie/think/deep", "magpie/think/deep", "custom_provider:magpie/think~deep"},
		{"magpie/think/v1.5-flash", "magpie/think/v1.5-flash", "custom_provider:magpie/think~v1.5-flash"},
		{"magpie/think/deep", "magpie/think/deep", "custom_provider:magpie/think~deep"},
	} {
		if err := f.Set(step.pick); err != nil {
			t.Fatal(err)
		}
		if got := a.Field("model").Get(); got != step.want {
			t.Fatalf("pick %q read back %q, want %q", step.pick, got, step.want)
		}
		if c, raw := readMiniMax(t, path); c.DefaultModel != step.model {
			t.Fatalf("pick %q wrote defaultModel %q, want %q:\n%s", step.pick, c.DefaultModel, step.model, raw)
		}
		check(testMiniMaxBiliPrefix+gw, true)
	}
	if err := a.Sync(); err != nil {
		t.Fatal(err)
	}
	if c, _ := readMiniMax(t, path); c.DefaultModel != "custom_provider:magpie/think~deep" {
		t.Fatalf("sync moved the model to %q", c.DefaultModel)
	}
	check(testMiniMaxBiliPrefix+gw, true)

	// disabling twice leaves the gateway once
	for range 2 {
		if err := MiniMaxThrough(a, ""); err != nil {
			t.Fatal(err)
		}
		check(gw, false)
	}

	// reopening the config from disk
	a = miniMax(home)
	check(gw, false)
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err != nil {
		t.Fatal(err)
	}
	a = miniMax(home)
	check(testMiniMaxBiliPrefix+gw, true)
}

func TestMiniMaxBiliNestedAndUnmanaged(t *testing.T) {
	home, path := miniMaxHome(t)
	a := miniMax(home)
	if err := a.Field("model").Set("magpie/think/deep"); err != nil {
		t.Fatal(err)
	}
	gw := gateway.URL()
	slot := mcodeEntry + ".options.baseURL"
	nested := strings.Repeat(testMiniMaxBiliPrefix, 3) + gw

	set := func(v string) {
		t.Helper()
		if err := edit.SetYAML(path, edit.KV{Path: slot, Value: v}); err != nil {
			t.Fatal(err)
		}
		a = miniMax(home)
	}

	// an old nested lane reads as on; a sync makes it one layer
	set(nested)
	if !MiniMaxBiliOn(a) {
		t.Fatal("deep repeated lane not read as on")
	}
	if err := a.Sync(); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != testMiniMaxBiliPrefix+gw {
		t.Fatalf("sync left %q", got)
	}

	// enabling over a deep nesting also leaves one layer
	set(nested)
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != testMiniMaxBiliPrefix+gw {
		t.Fatalf("enable left %q", got)
	}

	// disabling over a deep nesting takes every layer off
	set(nested)
	if err := MiniMaxThrough(a, ""); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != gw || MiniMaxBiliOn(a) {
		t.Fatalf("disable left %q", got)
	}

	// another port's proxy, another bili path, or an external upstream is
	// not ours: disable leaves it, enable refuses to wrap it, and a sync
	// writes the gateway directly as before
	for _, v := range []string{
		"http://127.0.0.1:9999/bili/" + gw,
		"http://127.0.0.1:8787/bili/anthropic/" + gw,
		testMiniMaxBiliPrefix + "https://remote.example/v1",
	} {
		set(v)
		if MiniMaxBiliOn(a) {
			t.Fatalf("%q read as on", v)
		}
		if err := MiniMaxThrough(a, ""); err != nil {
			t.Fatalf("disable %q: %v", v, err)
		}
		if got := MiniMaxURL(a); got != v {
			t.Fatalf("disable changed %q to %q", v, got)
		}
		if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err == nil {
			t.Fatalf("enable wrapped %q", v)
		}
		if got := MiniMaxURL(a); got != v {
			t.Fatalf("enable changed %q to %q", v, got)
		}
		if err := a.Sync(); err != nil {
			t.Fatal(err)
		}
		if got := MiniMaxURL(a); got != gw {
			t.Fatalf("sync left %q, want gateway", got)
		}
	}
}

func TestMiniMaxBiliNoEntryOrBroken(t *testing.T) {
	home, path := miniMaxHome(t)
	a := miniMax(home)
	if MiniMaxBiliOn(a) || MiniMaxURL(a) != "" {
		t.Fatal("without magpie's entry bili read as on")
	}
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err == nil {
		t.Fatal("enabled bili without magpie's entry")
	}
	if err := MiniMaxThrough(a, ""); err != nil {
		t.Fatalf("disabling without magpie's entry: %v", err)
	}
	if err := MiniMaxThrough(nil, testMiniMaxBiliPrefix); err == nil {
		t.Fatal("nil agent accepted")
	}
	if err := MiniMaxThrough(&Agent{ID: "dsh"}, testMiniMaxBiliPrefix); err == nil {
		t.Fatal("another agent accepted")
	}

	// an entry without options.baseURL gets the gateway behind the lane
	if err := os.WriteFile(path, []byte("defaultModel: minimax/MiniMax-M2.7\ncustom_provider:\n  magpie:\n    name: magpie\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a = miniMax(home)
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != testMiniMaxBiliPrefix+gateway.URL() {
		t.Fatalf("entry without baseURL: %q", got)
	}

	// broken YAML does not panic and is reported as not connected
	if err := os.WriteFile(path, []byte("custom_provider: [\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a = miniMax(home)
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err == nil {
		t.Fatal("broken config accepted")
	}
	if MiniMaxBiliOn(a) {
		t.Fatal("broken config read as on")
	}
}

func TestMiniMaxBiliSyncKeepsLaneAcrossGatewayPortMove(t *testing.T) {
	t.Setenv("MAGPIE_ADDR", "")
	home, path := miniMaxHome(t)
	wasPort := settings.Load().Port
	t.Cleanup(func() { setPort(t, wasPort) })
	setPort(t, 3593)
	a := miniMax(home)
	if err := a.Field("model").Set("magpie/think/deep"); err != nil {
		t.Fatal(err)
	}
	gwOld := gateway.URL()
	if gwOld != "http://127.0.0.1:3593" {
		t.Fatalf("old gateway %q", gwOld)
	}
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != testMiniMaxBiliPrefix+gwOld || !MiniMaxBiliOn(a) {
		t.Fatalf("old port lane %q, on %v", got, MiniMaxBiliOn(a))
	}

	setPort(t, 3594)
	gwNew := gateway.URL()
	if gwNew != "http://127.0.0.1:3594" {
		t.Fatalf("new gateway %q", gwNew)
	}

	// the old port is migration input only, never the destination: before
	// the sync the lane reads off, and enabling refuses that address
	if got := MiniMaxURL(a); got != testMiniMaxBiliPrefix+gwOld || MiniMaxBiliOn(a) {
		t.Fatalf("before sync: baseURL %q, on %v", got, MiniMaxBiliOn(a))
	}
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err == nil {
		t.Fatal("enable accepted a lane naming the old gateway port")
	}

	// sync keeps one layer, moves it to the new gateway, keeps keyAt(new)
	if err := a.Sync(); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != testMiniMaxBiliPrefix+gwNew || !MiniMaxBiliOn(a) {
		t.Fatalf("after sync: baseURL %q, on %v", got, MiniMaxBiliOn(a))
	}
	c, raw := readMiniMax(t, path)
	if c.CustomProvider["magpie"].Options["apiKey"] != gateway.Token {
		t.Fatalf("apiKey changed after port move:\n%s", raw)
	}
	if c.CustomProvider["work"].Options["baseURL"] != "https://llm.example.test/v1" {
		t.Fatalf("another provider changed after port move:\n%s", raw)
	}

	// repeated old port lanes collapse to one layer on the new gateway
	slot := mcodeEntry + ".options.baseURL"
	if err := edit.SetYAML(path, edit.KV{Path: slot, Value: strings.Repeat(testMiniMaxBiliPrefix, 2) + gwOld}); err != nil {
		t.Fatal(err)
	}
	a = miniMax(home)
	if err := a.Sync(); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != testMiniMaxBiliPrefix+gwNew || !MiniMaxBiliOn(a) {
		t.Fatalf("nested old port lane after sync: %q, on %v", got, MiniMaxBiliOn(a))
	}

	// after the move, disabling restores the new gateway and stays off
	if err := MiniMaxThrough(a, ""); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != gwNew || MiniMaxBiliOn(a) {
		t.Fatalf("disable after move left %q, on %v", got, MiniMaxBiliOn(a))
	}
	if err := a.Sync(); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != gwNew || MiniMaxBiliOn(a) {
		t.Fatalf("sync after disable left %q, on %v", got, MiniMaxBiliOn(a))
	}
	if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err != nil {
		t.Fatal(err)
	}
	if got := MiniMaxURL(a); got != testMiniMaxBiliPrefix+gwNew || !MiniMaxBiliOn(a) {
		t.Fatalf("re-enable left %q, on %v", got, MiniMaxBiliOn(a))
	}
}

func TestMiniMaxBiliSyncRejectsUnmanagedOldPortLanes(t *testing.T) {
	home, path := miniMaxHome(t)
	a := miniMax(home)
	if err := a.Field("model").Set("magpie/think/deep"); err != nil {
		t.Fatal(err)
	}
	gw := gateway.URL()
	slot := mcodeEntry + ".options.baseURL"
	old := "http://127.0.0.1:3593"
	if gw == old {
		old = "http://127.0.0.1:3595"
	}
	oldHost := strings.TrimPrefix(old, "http://")
	for _, v := range []string{
		"http://127.0.0.1:18787/bili/" + old,
		"http://127.0.0.1:8787/bili/anthropic/" + old,
		testMiniMaxBiliPrefix + old + "/v1",
		testMiniMaxBiliPrefix + old + "?x=1",
		testMiniMaxBiliPrefix + old + "#frag",
		testMiniMaxBiliPrefix + "http://user@" + oldHost,
		testMiniMaxBiliPrefix + "https://" + oldHost,
		testMiniMaxBiliPrefix + "http://192.0.2.7:3593",
		testMiniMaxBiliPrefix + "http://localhost:3593",
		testMiniMaxBiliPrefix + "http://127.0.0.1",
		testMiniMaxBiliPrefix + "http://127.0.0.1:70000",
		testMiniMaxBiliPrefix + "http://127.0.0.1:0",
		testMiniMaxBiliPrefix + "https://remote.example/v1",
	} {
		if err := edit.SetYAML(path, edit.KV{Path: slot, Value: v}); err != nil {
			t.Fatal(err)
		}
		a = miniMax(home)
		if MiniMaxBiliOn(a) {
			t.Fatalf("%q read as on", v)
		}
		if err := MiniMaxThrough(a, ""); err != nil {
			t.Fatalf("disable %q: %v", v, err)
		}
		if got := MiniMaxURL(a); got != v {
			t.Fatalf("disable changed %q to %q", v, got)
		}
		if err := MiniMaxThrough(a, testMiniMaxBiliPrefix); err == nil {
			t.Fatalf("enable wrapped %q", v)
		}
		if got := MiniMaxURL(a); got != v {
			t.Fatalf("enable changed %q to %q", v, got)
		}
		if err := a.Sync(); err != nil {
			t.Fatal(err)
		}
		if got := MiniMaxURL(a); got != gw || MiniMaxBiliOn(a) {
			t.Fatalf("sync left %q (on %v), want gateway %q", got, MiniMaxBiliOn(a), gw)
		}
	}
}
