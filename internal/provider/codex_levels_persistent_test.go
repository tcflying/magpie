package provider

import (
	"slices"
	"testing"
)

// Persistent is offered to every agent; Ultra only to Codex's.
func TestAgentEffortsKeepsPersistent(t *testing.T) {
	all := []string{"low", "medium", "high", "xhigh", "max", "ultra", PersistentEffort}
	if got, want := AgentEfforts("minimax-code", all), []string{"low", "medium", "high", "xhigh", "max", PersistentEffort}; !slices.Equal(got, want) {
		t.Fatalf("AgentEfforts(minimax-code) = %v, want %v", got, want)
	}
	if got := AgentEfforts("codex", all); !slices.Equal(got, all) {
		t.Fatalf("AgentEfforts(codex) = %v, want %v", got, all)
	}
	if got := AgentEfforts("claude", []string{"low", "high"}); !slices.Equal(got, []string{"low", "high"}) {
		t.Fatalf("AgentEfforts(claude) = %v, want it unchanged", got)
	}
}
