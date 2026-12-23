use crate::config::{js_string, js_truthy};
use serde_json::{Map, Value};
use std::fmt;

const REQUEST_FORMATS: [&str; 4] = ["chat-completions", "responses", "embeddings", "custom"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolError {
    pub message: String,
    pub error_type: String,
    pub parameter: Option<String>,
}

impl ProtocolError {
    pub fn new(
        message: impl Into<String>,
        error_type: impl Into<String>,
        parameter: Option<&str>,
    ) -> Self {
        Self {
            message: message.into(),
            error_type: error_type.into(),
            parameter: parameter.map(ToOwned::to_owned),
        }
    }

    pub fn status_code(&self) -> u16 {
        400
    }
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ProtocolError {}

pub fn normalize_request_format(value: Option<&Value>) -> &'static str {
    match value.and_then(Value::as_str) {
        Some("responses") => "responses",
        Some("embeddings") => "embeddings",
        Some("custom") => "custom",
        Some("chat-completions") => "chat-completions",
        _ => "chat-completions",
    }
}

pub fn is_convertible_format(format: &str) -> bool {
    format == "chat-completions" || format == "responses"
}

fn format_label(format: &str) -> &'static str {
    match format {
        "chat-completions" => "Chat Completions",
        "responses" => "Responses",
        "embeddings" => "Embeddings",
        _ => "Custom",
    }
}

fn insert_if_present(out: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(value) = value {
        out.insert(key.to_owned(), value.clone());
    }
}

fn spread_body(body: &Value, model: &str) -> Value {
    let mut out = body.as_object().cloned().unwrap_or_default();
    out.insert("model".into(), Value::String(model.to_owned()));
    Value::Object(out)
}

pub fn convert_request_body(
    body: &Value,
    inbound_format: Option<&Value>,
    upstream_format: Option<&Value>,
    model: &str,
) -> Result<Value, ProtocolError> {
    let source = normalize_request_format(inbound_format);
    let target = normalize_request_format(upstream_format);
    if source == target {
        return Ok(spread_body(body, model));
    }
    if source == "custom" || target == "custom" {
        return Ok(spread_body(body, model));
    }
    if !is_convertible_format(source) || !is_convertible_format(target) {
        return Err(ProtocolError::new(
            format!(
                "Cannot convert a {} request to the {} format.",
                format_label(source),
                format_label(target)
            ),
            "unsupported_format_conversion",
            None,
        ));
    }
    if body
        .get("stream")
        .is_some_and(|value| value == &Value::Bool(true))
    {
        return Err(ProtocolError::new(
            "Streaming requests cannot be converted between Chat Completions and Responses formats.",
            "unsupported_stream_conversion",
            None,
        ));
    }
    if source == "chat-completions" {
        chat_request_to_responses(body, model)
    } else {
        responses_request_to_chat(body, model)
    }
}

pub fn convert_response_body(
    body: &Value,
    upstream_format: Option<&Value>,
    outbound_format: Option<&Value>,
) -> Result<Value, ProtocolError> {
    let source = normalize_request_format(upstream_format);
    let target = normalize_request_format(outbound_format);
    if source == target {
        return Ok(body.clone());
    }
    if source == "custom" || target == "custom" {
        return Ok(body.clone());
    }
    if !is_convertible_format(source) || !is_convertible_format(target) {
        return Err(ProtocolError::new(
            format!(
                "Cannot convert a {} response to the {} format.",
                format_label(source),
                format_label(target)
            ),
            "unsupported_format_conversion",
            None,
        ));
    }
    if source == "chat-completions" {
        Ok(chat_response_to_responses(body))
    } else {
        Ok(responses_response_to_chat(body))
    }
}

fn assert_unsupported_fields(
    body: &Map<String, Value>,
    fields: &[&str],
    format: &str,
) -> Result<(), ProtocolError> {
    if let Some(field) = fields.iter().find(|field| body.contains_key(**field)) {
        return Err(ProtocolError::new(
            format!("{format} field cannot be converted safely: {field}"),
            "unsupported_parameter",
            Some(field),
        ));
    }
    Ok(())
}

fn chat_request_to_responses(body: &Value, model: &str) -> Result<Value, ProtocolError> {
    let object = body.as_object().cloned().unwrap_or_default();
    assert_unsupported_fields(
        &object,
        &["n", "logprobs", "top_logprobs"],
        "Chat Completions",
    )?;
    let mut rest = object.clone();
    let messages = rest
        .shift_remove("messages")
        .unwrap_or_else(|| Value::Array(vec![]));
    let max_tokens = rest.shift_remove("max_tokens");
    let max_completion_tokens = rest.shift_remove("max_completion_tokens");
    let tools = rest.shift_remove("tools");

    let messages_array = messages.as_array().cloned().unwrap_or_default();
    let input: Vec<Value> = messages_array
        .iter()
        .map(chat_message_to_response_input)
        .collect::<Result<Vec<_>, _>>()?;

    let mut converted = rest;
    converted.insert("model".into(), Value::String(model.to_owned()));
    converted.insert("input".into(), Value::Array(input));
    let max_output_tokens = match max_completion_tokens {
        Some(value) if !value.is_null() => Some(value),
        _ => max_tokens,
    };
    if let Some(value) = max_output_tokens {
        converted.insert("max_output_tokens".into(), value);
    }
    if let Some(Value::Array(items)) = tools {
        let mut converted_tools = Vec::with_capacity(items.len());
        for tool in &items {
            converted_tools.push(chat_tool_to_response_tool(tool)?);
        }
        converted.insert("tools".into(), Value::Array(converted_tools));
    }
    Ok(Value::Object(converted))
}

fn responses_request_to_chat(body: &Value, model: &str) -> Result<Value, ProtocolError> {
    let object = body.as_object().cloned().unwrap_or_default();
    assert_unsupported_fields(
        &object,
        &[
            "previous_response_id",
            "conversation",
            "include",
            "store",
            "truncation",
        ],
        "Responses",
    )?;
    let mut rest = object.clone();
    let input = rest.shift_remove("input");
    let instructions = rest.shift_remove("instructions");
    let max_output_tokens = rest.shift_remove("max_output_tokens");
    let tools = rest.shift_remove("tools");

    let mut messages = normalize_response_input(input.as_ref())?;
    if let Some(instructions) = instructions.filter(js_truthy) {
        let mut message = Map::new();
        message.insert("role".into(), Value::String("system".into()));
        message.insert("content".into(), instructions);
        messages.insert(0, Value::Object(message));
    }

    let mut converted = rest;
    converted.insert("model".into(), Value::String(model.to_owned()));
    converted.insert("messages".into(), Value::Array(messages));
    if let Some(value) = max_output_tokens {
        converted.insert("max_tokens".into(), value);
    }
    if let Some(Value::Array(items)) = tools {
        let mut converted_tools = Vec::with_capacity(items.len());
        for tool in &items {
            converted_tools.push(response_tool_to_chat_tool(tool)?);
        }
        converted.insert("tools".into(), Value::Array(converted_tools));
    }
    Ok(Value::Object(converted))
}

fn chat_message_to_response_input(message: &Value) -> Result<Value, ProtocolError> {
    let object = message.as_object();
    if object
        .and_then(|map| map.get("role"))
        .and_then(Value::as_str)
        == Some("tool")
    {
        let mut out = Map::new();
        out.insert("type".into(), Value::String("function_call_output".into()));
        if let Some(call_id) = object.and_then(|map| map.get("tool_call_id")) {
            out.insert("call_id".into(), call_id.clone());
        }
        if let Some(content) = object.and_then(|map| map.get("content")) {
            let output = match content {
                Value::String(text) => Value::String(text.clone()),
                other => serde_json::to_string(other)
                    .map(Value::String)
                    .unwrap_or(Value::Null),
            };
            out.insert("output".into(), output);
        }
        return Ok(Value::Object(out));
    }

    let mut out = object.cloned().unwrap_or_default();
    let content = object.and_then(|map| map.get("content"));
    let converted = convert_chat_content_to_responses(content)?;
    out.insert("content".into(), converted);
    Ok(Value::Object(out))
}

fn normalize_response_input(input: Option<&Value>) -> Result<Vec<Value>, ProtocolError> {
    match input {
        Some(Value::String(text)) => {
            let mut out = Map::new();
            out.insert("role".into(), Value::String("user".into()));
            out.insert("content".into(), Value::String(text.clone()));
            Ok(vec![Value::Object(out)])
        }
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let object = item.as_object();
                if object
                    .and_then(|map| map.get("type"))
                    .and_then(Value::as_str)
                    == Some("function_call_output")
                {
                    let mut converted = Map::new();
                    converted.insert("role".into(), Value::String("tool".into()));
                    if let Some(call_id) = object.and_then(|map| map.get("call_id")) {
                        converted.insert("tool_call_id".into(), call_id.clone());
                    }
                    if let Some(output) = object.and_then(|map| map.get("output")) {
                        converted.insert("content".into(), output.clone());
                    }
                    out.push(Value::Object(converted));
                    continue;
                }
                let role = match object.and_then(|map| map.get("role")) {
                    Some(value) if js_truthy(value) => js_string(value),
                    _ => "user".to_owned(),
                };
                let mut converted = Map::new();
                converted.insert("role".into(), Value::String(role));
                let content = object.and_then(|map| map.get("content"));
                converted.insert(
                    "content".into(),
                    convert_responses_content_to_chat(content)?,
                );
                out.push(Value::Object(converted));
            }
            Ok(out)
        }
        _ => Ok(vec![]),
    }
}

fn convert_chat_content_to_responses(content: Option<&Value>) -> Result<Value, ProtocolError> {
    let Some(content) = content else {
        return Ok(Value::String(String::new()));
    };
    if content.is_null() {
        return Ok(Value::String(String::new()));
    }
    let Some(items) = content.as_array() else {
        return Ok(content.clone());
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let object = item.as_object();
        let kind = object
            .and_then(|map| map.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        match kind {
            "text" => {
                let mut converted = Map::new();
                converted.insert("type".into(), Value::String("input_text".into()));
                let text = match object.and_then(|map| map.get("text")) {
                    Some(value) if js_truthy(value) => js_string(value),
                    _ => String::new(),
                };
                converted.insert("text".into(), Value::String(text));
                out.push(Value::Object(converted));
            }
            "image_url" => {
                let image = object.and_then(|map| map.get("image_url"));
                let mut converted = Map::new();
                converted.insert("type".into(), Value::String("input_image".into()));
                let url = match image {
                    Some(Value::String(url)) => Some(Value::String(url.clone())),
                    Some(Value::Object(map)) => map.get("url").cloned(),
                    _ => None,
                };
                if let Some(url) = url {
                    converted.insert("image_url".into(), url);
                }
                if let Some(Value::Object(map)) = image
                    && let Some(detail) = map.get("detail")
                {
                    converted.insert("detail".into(), detail.clone());
                }
                out.push(Value::Object(converted));
            }
            other => {
                let label = if other.is_empty() { "unknown" } else { other };
                return Err(ProtocolError::new(
                    format!("Chat content type cannot be converted safely: {label}"),
                    "unsupported_content",
                    None,
                ));
            }
        }
    }
    Ok(Value::Array(out))
}

fn convert_responses_content_to_chat(content: Option<&Value>) -> Result<Value, ProtocolError> {
    let Some(content) = content else {
        return Ok(Value::String(String::new()));
    };
    if content.is_null() {
        return Ok(Value::String(String::new()));
    }
    let Some(items) = content.as_array() else {
        return Ok(content.clone());
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let object = item.as_object();
        let kind = object
            .and_then(|map| map.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        match kind {
            "input_text" => {
                let mut converted = Map::new();
                converted.insert("type".into(), Value::String("text".into()));
                let text = match object.and_then(|map| map.get("text")) {
                    Some(value) if js_truthy(value) => js_string(value),
                    _ => String::new(),
                };
                converted.insert("text".into(), Value::String(text));
                out.push(Value::Object(converted));
            }
            "input_image" => {
                let mut image_url = Map::new();
                if let Some(url) = object.and_then(|map| map.get("image_url")) {
                    image_url.insert("url".into(), url.clone());
                }
                if let Some(detail) = object.and_then(|map| map.get("detail"))
                    && js_truthy(detail)
                {
                    image_url.insert("detail".into(), detail.clone());
                }
                let mut converted = Map::new();
                converted.insert("type".into(), Value::String("image_url".into()));
                converted.insert("image_url".into(), Value::Object(image_url));
                out.push(Value::Object(converted));
            }
            other => {
                let label = if other.is_empty() { "unknown" } else { other };
                return Err(ProtocolError::new(
                    format!("Responses content type cannot be converted safely: {label}"),
                    "unsupported_content",
                    None,
                ));
            }
        }
    }
    Ok(Value::Array(out))
}

fn chat_tool_to_response_tool(tool: &Value) -> Result<Value, ProtocolError> {
    let object = tool.as_object();
    let is_function = object
        .and_then(|map| map.get("type"))
        .and_then(Value::as_str)
        == Some("function");
    let function = object.and_then(|map| map.get("function"));
    let has_name = function
        .and_then(Value::as_object)
        .and_then(|map| map.get("name"))
        .is_some_and(js_truthy);
    if !is_function || !has_name {
        return Err(ProtocolError::new(
            "Only function tools can be converted to Responses format.",
            "unsupported_tool",
            None,
        ));
    }
    let mut out = Map::new();
    out.insert("type".into(), Value::String("function".into()));
    if let Some(Value::Object(definition)) = function {
        for (key, value) in definition {
            out.insert(key.clone(), value.clone());
        }
    }
    Ok(Value::Object(out))
}

fn response_tool_to_chat_tool(tool: &Value) -> Result<Value, ProtocolError> {
    let object = tool.as_object();
    let is_function = object
        .and_then(|map| map.get("type"))
        .and_then(Value::as_str)
        == Some("function");
    let has_name = object
        .and_then(|map| map.get("name"))
        .is_some_and(js_truthy);
    if !is_function || !has_name {
        return Err(ProtocolError::new(
            "Only function tools can be converted to Chat Completions format.",
            "unsupported_tool",
            None,
        ));
    }
    let mut definition = object.cloned().unwrap_or_default();
    definition.shift_remove("type");
    let mut out = Map::new();
    out.insert("type".into(), Value::String("function".into()));
    out.insert("function".into(), Value::Object(definition));
    Ok(Value::Object(out))
}

fn chat_response_to_responses(body: &Value) -> Value {
    let body_object = body.as_object();
    let choice = body
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(Value::as_object);
    let message = choice
        .and_then(|map| map.get("message"))
        .and_then(Value::as_object);

    let mut output: Vec<Value> = Vec::new();
    if let Some(content) = message
        .and_then(|map| map.get("content"))
        .filter(|value| !value.is_null())
    {
        let id_source = match body_object.and_then(|map| map.get("id")) {
            Some(value) if js_truthy(value) => js_string(value),
            _ => "router".to_owned(),
        };
        let mut text = Map::new();
        text.insert("type".into(), Value::String("output_text".into()));
        text.insert("text".into(), Value::String(js_string(content)));
        text.insert("annotations".into(), Value::Array(vec![]));
        let mut entry = Map::new();
        entry.insert("id".into(), Value::String(format!("msg_{id_source}")));
        entry.insert("type".into(), Value::String("message".into()));
        entry.insert("role".into(), Value::String("assistant".into()));
        entry.insert("status".into(), Value::String("completed".into()));
        entry.insert("content".into(), Value::Array(vec![Value::Object(text)]));
        output.push(Value::Object(entry));
    }
    if let Some(Value::Array(tool_calls)) = message.and_then(|map| map.get("tool_calls")) {
        for tool_call in tool_calls {
            let call = tool_call.as_object();
            let function = call
                .and_then(|map| map.get("function"))
                .and_then(Value::as_object);
            let mut entry = Map::new();
            if let Some(id) = call.and_then(|map| map.get("id")) {
                entry.insert("id".into(), id.clone());
                entry.insert("call_id".into(), id.clone());
            }
            entry.insert("type".into(), Value::String("function_call".into()));
            if let Some(name) = function.and_then(|map| map.get("name")) {
                entry.insert("name".into(), name.clone());
            }
            let arguments = match function.and_then(|map| map.get("arguments")) {
                Some(value) if js_truthy(value) => js_string(value),
                _ => String::new(),
            };
            entry.insert("arguments".into(), Value::String(arguments));
            entry.insert("status".into(), Value::String("completed".into()));
            output.push(Value::Object(entry));
        }
    }

    let mut out = Map::new();
    insert_if_present(&mut out, "id", body_object.and_then(|map| map.get("id")));
    out.insert("object".into(), Value::String("response".into()));
    insert_if_present(
        &mut out,
        "created_at",
        body_object.and_then(|map| map.get("created")),
    );
    out.insert("status".into(), Value::String("completed".into()));
    insert_if_present(
        &mut out,
        "model",
        body_object.and_then(|map| map.get("model")),
    );
    out.insert("output".into(), Value::Array(output));
    if let Some(usage) = body.get("usage").filter(|value| js_truthy(value))
        && let Some(usage) = usage.as_object()
    {
        let mut converted = Map::new();
        insert_if_present(&mut converted, "input_tokens", usage.get("prompt_tokens"));
        insert_if_present(
            &mut converted,
            "output_tokens",
            usage.get("completion_tokens"),
        );
        insert_if_present(&mut converted, "total_tokens", usage.get("total_tokens"));
        out.insert("usage".into(), Value::Object(converted));
    }
    Value::Object(out)
}

fn responses_response_to_chat(body: &Value) -> Value {
    let body_object = body.as_object();
    let output = body
        .get("output")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let text = output
        .iter()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("message"))
        .flat_map(|item| {
            item.get("content")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        })
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("output_text"))
        .map(|item| match item.get("text") {
            Some(value) if js_truthy(value) => js_string(value),
            _ => String::new(),
        })
        .collect::<String>();

    let tool_calls: Vec<Value> = output
        .iter()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("function_call"))
        .map(|item| {
            let mut function = Map::new();
            if let Some(name) = item.get("name") {
                function.insert("name".into(), name.clone());
            }
            let arguments = match item.get("arguments") {
                Some(value) if js_truthy(value) => js_string(value),
                _ => String::new(),
            };
            function.insert("arguments".into(), Value::String(arguments));
            let mut call = Map::new();
            let id = item
                .get("call_id")
                .filter(|value| js_truthy(value))
                .or_else(|| item.get("id").filter(|value| js_truthy(value)));
            insert_if_present(&mut call, "id", id);
            call.insert("type".into(), Value::String("function".into()));
            call.insert("function".into(), Value::Object(function));
            Value::Object(call)
        })
        .collect();

    let mut message = Map::new();
    message.insert("role".into(), Value::String("assistant".into()));
    message.insert(
        "content".into(),
        if text.is_empty() {
            Value::Null
        } else {
            Value::String(text)
        },
    );
    if !tool_calls.is_empty() {
        message.insert("tool_calls".into(), Value::Array(tool_calls.clone()));
    }
    let mut choice = Map::new();
    choice.insert("index".into(), Value::Number(0.into()));
    choice.insert("message".into(), Value::Object(message));
    choice.insert(
        "finish_reason".into(),
        Value::String(
            if tool_calls.is_empty() {
                "stop"
            } else {
                "tool_calls"
            }
            .into(),
        ),
    );

    let mut out = Map::new();
    insert_if_present(&mut out, "id", body_object.and_then(|map| map.get("id")));
    out.insert("object".into(), Value::String("chat.completion".into()));
    insert_if_present(
        &mut out,
        "created",
        body_object.and_then(|map| map.get("created_at")),
    );
    insert_if_present(
        &mut out,
        "model",
        body_object.and_then(|map| map.get("model")),
    );
    out.insert("choices".into(), Value::Array(vec![Value::Object(choice)]));
    if let Some(usage) = body.get("usage").filter(|value| js_truthy(value))
        && let Some(usage) = usage.as_object()
    {
        let mut converted = Map::new();
        insert_if_present(&mut converted, "prompt_tokens", usage.get("input_tokens"));
        insert_if_present(
            &mut converted,
            "completion_tokens",
            usage.get("output_tokens"),
        );
        insert_if_present(&mut converted, "total_tokens", usage.get("total_tokens"));
        out.insert("usage".into(), Value::Object(converted));
    }
    Value::Object(out)
}

pub fn format_labels() -> Vec<&'static str> {
    REQUEST_FORMATS.to_vec()
}
