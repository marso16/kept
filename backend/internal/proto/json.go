package proto

import (
	"encoding/json"
	"reflect"
)

// MarshalLists is json.Marshal, except that a nil list or map goes out as
// [] or {} instead of null: the apps expect lists to be lists, as the Rust
// server sent them.
func MarshalLists(v any) ([]byte, error) {
	if v == nil {
		return []byte("null"), nil
	}
	return json.Marshal(withLists(reflect.ValueOf(v)).Interface())
}

// withLists returns a copy of v with every nil slice and map made empty.
func withLists(v reflect.Value) reflect.Value {
	switch v.Kind() {
	case reflect.Pointer:
		if v.IsNil() {
			return v
		}
		inner := withLists(v.Elem())
		p := reflect.New(inner.Type())
		p.Elem().Set(inner)
		return p
	case reflect.Interface:
		if v.IsNil() {
			return v
		}
		inner := withLists(v.Elem())
		out := reflect.New(v.Type()).Elem()
		out.Set(inner)
		return out
	case reflect.Struct:
		out := reflect.New(v.Type()).Elem()
		out.Set(v)
		for i := 0; i < v.NumField(); i++ {
			if !v.Type().Field(i).IsExported() {
				continue
			}
			out.Field(i).Set(withLists(v.Field(i)))
		}
		return out
	case reflect.Slice:
		if v.Type().Elem().Kind() == reflect.Uint8 {
			return v // []byte is JSON base64 by design (none in the API).
		}
		if v.IsNil() {
			return reflect.MakeSlice(v.Type(), 0, 0)
		}
		out := reflect.MakeSlice(v.Type(), v.Len(), v.Len())
		for i := 0; i < v.Len(); i++ {
			out.Index(i).Set(withLists(v.Index(i)))
		}
		return out
	case reflect.Map:
		if v.IsNil() {
			return reflect.MakeMap(v.Type())
		}
		out := reflect.MakeMapWithSize(v.Type(), v.Len())
		iter := v.MapRange()
		for iter.Next() {
			out.SetMapIndex(iter.Key(), withLists(iter.Value()))
		}
		return out
	default:
		return v
	}
}
