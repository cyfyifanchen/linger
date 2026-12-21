package native

import "time"

// EventKind identifies a native provider observation.
type EventKind string

const (
	EventText      EventKind = "text"
	EventReasoning EventKind = "thinking"
	EventToolCall  EventKind = "tool-use"
	// EventToolCallStart marks that the model started composing a tool call
	// before execution arguments are complete.
	EventToolCallStart EventKind = "tool-use-start"
	// EventToolCallAbandoned closes an unexecuted composition with Status as its outcome.
	EventToolCallAbandoned EventKind = "tool-use-abandoned"
	// EventResponding signals visible answer text that a full message will publish.
	EventResponding EventKind = "responding"
	// EventAwaitingModel marks an outgoing provider request.
	EventAwaitingModel EventKind = "awaiting-model"
	// EventPrefillProgress reports per-request queue or context-prefill progress.
	EventPrefillProgress EventKind = "prefill-progress"
	// EventImageOmitted reports why a model did not receive image content.
	EventImageOmitted EventKind = "image-omitted"
	// EventReview identifies a remote review by ID and Title. Status closes it.
	EventReview EventKind = "review"
	// EventCompaction opens native context compaction or closes it with Status.
	EventCompaction   EventKind = "compaction"
	EventToolOutput   EventKind = "tool-result"
	EventToolProgress EventKind = "tool-progress"
	EventStatus       EventKind = "status"
	EventRetry        EventKind = "retry"
	EventError        EventKind = "error"
	EventLog          EventKind = "log"
	EventPlan         EventKind = "plan"
	EventHumanPrompt  EventKind = "human-interaction"
	// EventBackgroundWaiting reports that a Turn went idle on model output while
	// one or more native background tools remain open.
	EventBackgroundWaiting EventKind = "background-waiting"
	// EventBackgroundResumed reports that a Turn resumed active model execution
	// after waiting on background tools.
	EventBackgroundResumed EventKind = "background-resumed"
	// EventModelResponse is one completed model request; Response holds it.
	EventModelResponse EventKind = "model-response"
)

// BackgroundTool describes one open background tool call held while a Turn waits.
type BackgroundTool struct {
	CallID    string
	ToolName  string
	StartedAt time.Time
}

// PrefillProgress reports per-request queue or context-prefill progress from a
// local inference engine before the first output delta arrives.
type PrefillProgress struct {
	Stage   string
	Done    int64
	Total   int64
	Cached  int64
	Percent *int
}

// Event is one progress observation of a Run.
type Event struct {
	// SentAt is when the turn was dispatched (turn-started status events).
	SentAt time.Time
	// ObservedAt is when the Daemon read the frame behind a text or tool event.
	ObservedAt time.Time
	// ModelMessageID names the model message behind text or reasoning events.
	// Tool events never copy it into ID.
	ModelMessageID string
	Kind           EventKind
	ID             string
	Body           string
	Title          string
	// Complete marks that a reasoning block has ended, so buffered text
	// without a newline or closing bold heading becomes its title.
	Complete bool
	// SummaryIndex identifies a public reasoning summary fragment within ID.
	SummaryIndex *int
	// Summary contains the final public parts on completion of a keyed reasoning item.
	Summary []string
	// CompositionKey correlates a streaming block before the invocation ID is known.
	CompositionKey string
	ToolName       string
	InvocationID   string
	Input          map[string]any
	// StreamingText distinguishes an incremental reply chunk from a published answer.
	StreamingText bool
	// IsError preserves a native tool error independently of the activity outcome.
	IsError   bool
	Output    string
	Status    string
	Level     string
	SessionID string
	// TurnID on a status event means the turn started.
	TurnID        string
	ProcessReused *bool
	// ActivityKind is the Runtime-neutral class of a tool call (Activity*
	// constants). Empty means ActivityTool.
	ActivityKind string
	// ActivityTitle is the Runtime's own one-line description of a tool
	// call, such as the description Claude writes for a Bash command.
	ActivityTitle string
	// Response is the completed model request of an EventModelResponse.
	Response *ModelResponse
	// Diagnostics carries structured provider error metadata on EventRetry.
	Diagnostics *RuntimeFailureDiagnostics
	// BackgroundTools lists open background tools on EventBackgroundWaiting.
	BackgroundTools []BackgroundTool
	// BackgroundTrigger names what resumed execution on EventBackgroundResumed.
	BackgroundTrigger string
	// PrefillProgress carries queue or prefill progress on EventPrefillProgress.
	PrefillProgress *PrefillProgress
}
