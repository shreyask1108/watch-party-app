package protocol

// Conformance test: fails if the Go types disagree with ../schema/protocol.schema.json.
// The TypeScript side is generated from the same schema and checked in ../test.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"
)

type node = map[string]any

// goTypes lists every Go type that mirrors a schema $def. Names must match.
var goTypes = []reflect.Type{
	reflect.TypeFor[PartyStatus](), reflect.TypeFor[HeartbeatState](), reflect.TypeFor[ClientStatus](),
	reflect.TypeFor[CommandAction](), reflect.TypeFor[Presence](), reflect.TypeFor[PresenceEvent](),
	reflect.TypeFor[ReactionId](), reflect.TypeFor[EndReason](), reflect.TypeFor[ForceDisconnectReason](),
	reflect.TypeFor[ErrorCode](),

	reflect.TypeFor[PartyState](), reflect.TypeFor[Participant](), reflect.TypeFor[Content](),
	reflect.TypeFor[ChatMessage](), reflect.TypeFor[You](),

	reflect.TypeFor[PingMessage](), reflect.TypeFor[HeartbeatMessage](), reflect.TypeFor[StatusMessage](),
	reflect.TypeFor[CmdMessage](), reflect.TypeFor[SelectContentMessage](), reflect.TypeFor[EndPartyMessage](),
	reflect.TypeFor[MuteMessage](), reflect.TypeFor[KickMessage](), reflect.TypeFor[ChatSendMessage](),
	reflect.TypeFor[ReactionMessage](), reflect.TypeFor[LeaveMessage](),

	reflect.TypeFor[SnapshotMessage](), reflect.TypeFor[PongMessage](), reflect.TypeFor[StateMessage](),
	reflect.TypeFor[ChatBroadcastMessage](), reflect.TypeFor[ReactionsMessage](), reflect.TypeFor[PresenceMessage](),
	reflect.TypeFor[HostAbsentMessage](), reflect.TypeFor[HostReturnedMessage](), reflect.TypeFor[PartyEndedMessage](),
	reflect.TypeFor[ForceDisconnectMessage](), reflect.TypeFor[ReconnectHintMessage](), reflect.TypeFor[ErrorMessage](),
}

// enumValues maps each enum $def to its Go "all values" slice.
var enumValues = map[string]any{
	"PartyStatus":           PartyStatuses,
	"HeartbeatState":        HeartbeatStates,
	"ClientStatus":          ClientStatuses,
	"CommandAction":         CommandActions,
	"Presence":              Presences,
	"PresenceEvent":         PresenceEvents,
	"ReactionId":            ReactionIds,
	"EndReason":             EndReasons,
	"ForceDisconnectReason": ForceDisconnectReasons,
	"ErrorCode":             ErrorCodes,
}

var unions = map[string]map[MessageType]func() any{
	"ClientMessage": ClientMessages,
	"ServerMessage": ServerMessages,
}

func loadDefs(t *testing.T) map[string]node {
	t.Helper()
	raw, err := os.ReadFile("../schema/protocol.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Defs map[string]node `json:"$defs"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	return schema.Defs
}

func refName(n node) (string, bool) {
	ref, ok := n["$ref"].(string)
	return strings.TrimPrefix(ref, "#/$defs/"), ok
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func TestEveryDefHasAGoTypeWithTheSameName(t *testing.T) {
	defs := loadDefs(t)
	var want []string
	for name := range defs {
		if _, isUnion := unions[name]; !isUnion {
			want = append(want, name)
		}
	}
	var got []string
	for _, typ := range goTypes {
		got = append(got, typ.Name())
	}
	sort.Strings(want)
	sort.Strings(got)
	if !slices.Equal(want, got) {
		t.Fatalf("schema $defs and Go types differ\nschema: %v\ngo:     %v", want, got)
	}
}

func TestEnumsMatchSchema(t *testing.T) {
	defs := loadDefs(t)
	for _, name := range sortedKeys(defs) {
		def := defs[name]
		schemaVals, isEnum := def["enum"].([]any)
		if !isEnum {
			continue
		}
		goSlice, ok := enumValues[name]
		if !ok {
			t.Errorf("enum %s: no Go values slice registered", name)
			continue
		}
		var want, got []string
		for _, v := range schemaVals {
			want = append(want, v.(string))
		}
		rv := reflect.ValueOf(goSlice)
		if rv.Type().Elem().Name() != name {
			t.Errorf("enum %s: values slice has element type %s", name, rv.Type().Elem().Name())
		}
		for i := range rv.Len() {
			got = append(got, rv.Index(i).String())
		}
		if !slices.Equal(want, got) {
			t.Errorf("enum %s differs\nschema: %v\ngo:     %v", name, want, got)
		}
	}
}

func TestStructsMatchSchema(t *testing.T) {
	defs := loadDefs(t)
	for _, typ := range goTypes {
		def := defs[typ.Name()]
		if def["type"] != "object" {
			continue
		}
		t.Run(typ.Name(), func(t *testing.T) {
			checkStruct(t, defs, def, typ)
		})
	}
}

type goField struct {
	typ       reflect.Type
	omitempty bool
}

// jsonFields flattens embedded structs the way encoding/json does.
func jsonFields(typ reflect.Type) map[string]goField {
	out := map[string]goField{}
	for i := range typ.NumField() {
		f := typ.Field(i)
		if f.Anonymous && f.Type.Kind() == reflect.Struct {
			for k, v := range jsonFields(f.Type) {
				out[k] = v
			}
			continue
		}
		name, opts, _ := strings.Cut(f.Tag.Get("json"), ",")
		if name == "" || name == "-" {
			continue
		}
		out[name] = goField{typ: f.Type, omitempty: strings.Contains(opts, "omitempty")}
	}
	return out
}

func checkStruct(t *testing.T, defs map[string]node, def node, typ reflect.Type) {
	t.Helper()
	props, _ := def["properties"].(node)
	required := map[string]bool{}
	for _, r := range def["required"].([]any) {
		required[r.(string)] = true
	}
	fields := jsonFields(typ)

	var schemaNames, goNames []string
	for k := range props {
		schemaNames = append(schemaNames, k)
	}
	for k := range fields {
		goNames = append(goNames, k)
	}
	sort.Strings(schemaNames)
	sort.Strings(goNames)
	if !slices.Equal(schemaNames, goNames) {
		t.Fatalf("fields differ\nschema: %v\ngo:     %v", schemaNames, goNames)
	}

	for _, name := range schemaNames {
		prop := props[name].(node)
		f := fields[name]
		nullable := isNullable(prop)
		switch {
		case required[name] && f.omitempty:
			t.Errorf("%s: required in schema but omitempty in Go", name)
		case !required[name] && !f.omitempty:
			t.Errorf("%s: optional in schema but not omitempty in Go", name)
		case nullable && f.typ.Kind() != reflect.Pointer:
			t.Errorf("%s: nullable in schema but Go type %s is not a pointer", name, f.typ)
		case !nullable && required[name] && f.typ.Kind() == reflect.Pointer:
			t.Errorf("%s: required non-null in schema but Go type %s is a pointer", name, f.typ)
		}
		ft := f.typ
		if ft.Kind() == reflect.Pointer {
			ft = ft.Elem()
		}
		if err := checkType(defs, stripNull(prop), ft); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func isNullable(n node) bool {
	if types, ok := n["type"].([]any); ok {
		return slices.Contains(types, any("null"))
	}
	if alts, ok := n["oneOf"].([]any); ok {
		for _, a := range alts {
			if a.(node)["type"] == "null" {
				return true
			}
		}
	}
	return false
}

// stripNull returns the non-null branch of a nullable schema node.
func stripNull(n node) node {
	if types, ok := n["type"].([]any); ok {
		for _, ty := range types {
			if ty != "null" {
				out := node{}
				for k, v := range n {
					out[k] = v
				}
				out["type"] = ty
				return out
			}
		}
	}
	if alts, ok := n["oneOf"].([]any); ok {
		for _, a := range alts {
			if a.(node)["type"] != "null" {
				return a.(node)
			}
		}
	}
	return n
}

func checkType(defs map[string]node, n node, typ reflect.Type) error {
	if ref, ok := refName(n); ok {
		if typ.Name() != ref {
			return fmt.Errorf("schema $ref %s, Go type %s", ref, typ)
		}
		return nil // the referenced def is checked on its own
	}
	if _, ok := n["const"]; ok {
		if typ != reflect.TypeFor[MessageType]() {
			return fmt.Errorf("const field should be MessageType, got %s", typ)
		}
		return nil
	}
	kinds := map[string]reflect.Kind{
		"string": reflect.String, "integer": reflect.Int64, "boolean": reflect.Bool,
		"array": reflect.Slice, "object": reflect.Map,
	}
	want, ok := kinds[fmt.Sprint(n["type"])]
	if !ok {
		return fmt.Errorf("unsupported schema node %v", n)
	}
	if typ.Kind() != want {
		return fmt.Errorf("schema %v, Go kind %s", n["type"], typ.Kind())
	}
	switch want {
	case reflect.Slice:
		return checkType(defs, n["items"].(node), typ.Elem())
	case reflect.Map:
		if keys, ok := n["propertyNames"].(node); ok {
			if err := checkType(defs, keys, typ.Key()); err != nil {
				return fmt.Errorf("map key: %w", err)
			}
		} else if typ.Key().Kind() != reflect.String {
			return fmt.Errorf("map key should be string, got %s", typ.Key())
		}
		return checkType(defs, n["additionalProperties"].(node), typ.Elem())
	}
	return nil
}

func TestMessageRegistriesMatchUnions(t *testing.T) {
	defs := loadDefs(t)
	for _, union := range sortedKeys(unions) {
		registry := unions[union]
		members := defs[union]["oneOf"].([]any)
		if len(members) != len(registry) {
			t.Errorf("%s: schema has %d members, Go registry has %d", union, len(members), len(registry))
		}
		for _, m := range members {
			defName, _ := refName(m.(node))
			msgType := MessageType(defs[defName]["properties"].(node)["type"].(node)["const"].(string))
			ctor, ok := registry[msgType]
			if !ok {
				t.Errorf("%s: %s (%s) missing from Go registry", union, msgType, defName)
				continue
			}
			if got := reflect.TypeOf(ctor()).Elem().Name(); got != defName {
				t.Errorf("%s: %s maps to %s, schema says %s", union, msgType, got, defName)
			}
		}
	}
}

// TestFixturesRoundTrip decodes every shared fixture strictly into its Go type
// and re-encodes it; the output must equal the input exactly.
func TestFixturesRoundTrip(t *testing.T) {
	for dir, registry := range map[string]map[MessageType]func() any{
		"client": ClientMessages,
		"server": ServerMessages,
	} {
		files, err := filepath.Glob(filepath.Join("..", "fixtures", dir, "*.json"))
		if err != nil || len(files) == 0 {
			t.Fatalf("no fixtures in %s: %v", dir, err)
		}
		for _, file := range files {
			defName := strings.TrimSuffix(filepath.Base(file), ".json")
			t.Run(dir+"/"+defName, func(t *testing.T) {
				raw, err := os.ReadFile(file)
				if err != nil {
					t.Fatal(err)
				}
				var examples []json.RawMessage
				if err := json.Unmarshal(raw, &examples); err != nil {
					t.Fatal(err)
				}
				for _, ex := range examples {
					var head struct{ Type MessageType }
					if err := json.Unmarshal(ex, &head); err != nil {
						t.Fatal(err)
					}
					msg := registry[head.Type]()
					if got := reflect.TypeOf(msg).Elem().Name(); got != defName {
						t.Fatalf("fixture file %s holds a %s", defName, got)
					}
					dec := json.NewDecoder(bytes.NewReader(ex))
					dec.DisallowUnknownFields()
					if err := dec.Decode(msg); err != nil {
						t.Fatalf("decode %s: %v", ex, err)
					}
					out, err := json.Marshal(msg)
					if err != nil {
						t.Fatal(err)
					}
					var want, got any
					_ = json.Unmarshal(ex, &want)
					_ = json.Unmarshal(out, &got)
					if !reflect.DeepEqual(want, got) {
						t.Errorf("round trip changed the message\nin:  %s\nout: %s", ex, out)
					}
				}
			})
		}
	}
}
