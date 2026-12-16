package plugins

import (
	"encoding/json"
	"errors"
	"strings"
)

// Both transports issue positive numeric IDs. Zero denotes a notification.
type mcpRequest struct {
	ID     int64  `json:"id,omitempty"`
	Method string `json:"method"`
	Params any    `json:"params,omitempty"`
}

func (r mcpRequest) encode() ([]byte, error) {
	return json.Marshal(struct {
		JSONRPC string `json:"jsonrpc"`
		mcpRequest
	}{"2.0", r})
}

type mcpResponse struct {
	ID     int64           `json:"id"`
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Message string          `json:"message"`
		Data    json.RawMessage `json:"data"`
	} `json:"error"`
}

func decodeMCPResponse(raw []byte) (mcpResponse, bool) {
	var frame mcpResponse
	err := json.Unmarshal(raw, &frame)
	return frame, err == nil && frame.ID > 0 && frame.Method == "" && (frame.Result != nil) != (frame.Error != nil)
}

func (r mcpResponse) result() (json.RawMessage, error) {
	if r.Error != nil {
		return nil, rpcRefusal(r.Error.Message)
	}
	return r.Result, nil
}

// Keep discovery atomic across pages. An error must not grant a partial tool set.
func listMCPTools(call func(map[string]string) (json.RawMessage, error)) ([]mcpToolDef, error) {
	params := map[string]string{}
	names, cursors := map[string]bool{}, map[string]bool{}
	var tools []mcpToolDef
	for range maxConnectorTools {
		raw, err := call(params)
		if err != nil {
			return nil, err
		}
		var page struct {
			Tools      []mcpToolDef `json:"tools"`
			NextCursor string       `json:"nextCursor"`
		}
		if json.Unmarshal(raw, &page) != nil || page.Tools == nil {
			return nil, errors.New("invalid MCP tool list")
		}
		for _, item := range page.Tools {
			item.Name = strings.TrimSpace(item.Name)
			if item.Name == "" || len(item.Name) > 128 || names[item.Name] {
				continue
			}
			names[item.Name] = true
			item.Description = clipString(strings.TrimSpace(item.Description), 512)
			if len(item.InputSchema) == 0 {
				item.InputSchema = json.RawMessage(`{"type":"object","properties":{}}`)
			}
			tools = append(tools, item)
			if len(tools) == maxConnectorTools {
				return tools, nil
			}
		}
		if page.NextCursor == "" {
			return tools, nil
		}
		if cursors[page.NextCursor] {
			return nil, errors.New("repeated MCP tool cursor")
		}
		cursors[page.NextCursor] = true
		params["cursor"] = page.NextCursor
	}
	return nil, errors.New("too many MCP tool pages")
}
