package admin

// Response DTOs (004 §8.3). Aggregates only: no type here has a field for a
// user id, email, display name, chat text, or feedback author (AC-19).

type Percentiles struct {
	P50 *float64 `json:"p50"`
	P90 *float64 `json:"p90"`
}

type WatchPct struct {
	All            *float64 `json:"all"`
	NonSubscribers *float64 `json:"nonSubscribers"`
}

type Rating struct {
	Mean         *float64         `json:"mean"`
	Distribution map[string]int64 `json:"distribution"`
}

type Overview struct {
	Parties                          int64            `json:"parties"`
	Participants                     int64            `json:"participants"`
	UniqueJoiners                    int64            `json:"uniqueJoiners"`
	ParticipantsPerParty             Percentiles      `json:"participantsPerParty"`
	WatchPct                         WatchPct         `json:"watchPct"`
	CompletionRate                   *float64         `json:"completionRate"`
	EndReasons                       map[string]int64 `json:"endReasons"`
	Rating                           Rating           `json:"rating"`
	InteractionsPerParticipantMinute *float64         `json:"interactionsPerParticipantMinute"`
}

type Point struct {
	Bucket string   `json:"bucket"`
	Value  *float64 `json:"value"`
}

type Timeseries struct {
	Metric      string  `json:"metric"`
	Granularity string  `json:"granularity"`
	Points      []Point `json:"points"`
}

type Stage struct {
	Stage        string   `json:"stage"`
	Users        int64    `json:"users"`
	FromPrevious *float64 `json:"fromPrevious,omitempty"`
	// ClientReported marks a stage counted from client-reported events
	// (004 §1.5): shown, never a conversion.
	ClientReported bool `json:"clientReported,omitempty"`
}

type Funnel struct {
	Funnel string  `json:"funnel"`
	Stages []Stage `json:"stages"`
}

type Arm struct {
	Users     int64   `json:"users"`
	Converted int64   `json:"converted"`
	Rate      float64 `json:"rate"`
}

type Conversion struct {
	Window             string   `json:"window"`
	Exposed            Arm      `json:"exposed"`
	Holdout            Arm      `json:"holdout"`
	LiftPct            *float64 `json:"liftPct"`
	InsufficientSample bool     `json:"insufficientSample"`
}

type FeedbackItem struct {
	PartyId   string  `json:"partyId"`
	Rating    int     `json:"rating"`
	Comment   *string `json:"comment"`
	CreatedAt string  `json:"createdAt"`
}

type FeedbackPage struct {
	Items      []FeedbackItem `json:"items"`
	NextCursor *string        `json:"nextCursor"`
}
