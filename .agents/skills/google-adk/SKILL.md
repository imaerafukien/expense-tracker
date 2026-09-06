---
name: google-adk
description: Guide and schema reference for building declarative agents using the Google Cloud Agent Development Kit (ADK) and Vertex AI Agent Engine with Gemini 3.7 Flash and Gemini 3.5 Flash-Lite.
---

# Google Cloud ADK & Vertex AI Declarative Agent Reference

This skill guides the design, configuration, and implementation of declarative AI agents on Google Cloud Platform.

## 1. Declarative Agent Spec (`agent.yaml`)

Declarative agents specify persona, models, tools, artifacts, and auth delegation in standard YAML:

```yaml
apiVersion: agents.google.com/v1alpha1
kind: DeclarativeAgent
metadata:
  name: expense-tracker-copilot
  version: 1.0.0
  description: Multimodal personal finance assistant.

spec:
  model:
    provider: vertex_ai
    name: gemini-3.8-flash
    parameters:
      temperature: 0.1
      media_resolution: high   # High-resolution vision for small font OCR
      thinking_level: low      # Low reasoning depth for fast mathematical verification

  auth:
    type: firebase_auth_token_forwarding
    header: Authorization

  system_instructions: |
    You are an expert personal finance assistant.
    Extract receipts into `receipt_breakdown` artifacts.
    Match items against categories and accounts via MCP tools.
    Always require confirmation before saving transactions.

  tools:
    - type: mcp
      name: expense-tracker-mcp
      connection:
        endpoint: https://<cloud-run-url>/sse
        transport: sse
      exported_tools:
        - get_categories
        - get_accounts
        - add_transaction

  artifacts:
    - name: receipt_breakdown
      type: application/json
```

## 2. Gemini 3 Multimodal Parameters

- **`media_resolution`**:
  - `low`: Fastest, lowest token cost. Suitable for icons and thumbnails.
  - `medium`: Standard resolution.
  - `high`: (Recommended for Receipts) High detail for thermal print, small numbers, and line items.
  - `ultra_high`: Maximum precision for dense documents and blueprints.

- **`thinking_level`**:
  - `minimal`: Direct generation without reasoning traces.
  - `low`: (Recommended for Arithmetic) Performs a fast internal sanity check on totals and taxes.
  - `high`: Deep reasoning for complex data reconciliation.

## 3. Session Artifact Pattern

1. Agent receives `gs://` URI from client.
2. Ingests image with Gemini 3.7 Flash.
3. Emits `receipt_breakdown` JSON artifact to the client.
4. Client renders UI checkboxes.
5. User selection triggers `add_transaction` MCP tool.

---

## 4. Official Documentation References

- **Google Cloud Vertex AI Documentation**: [https://cloud.google.com/vertex-ai/docs](https://cloud.google.com/vertex-ai/docs)
- **Vertex AI Model Garden (Gemini 3.7 Flash & 3.5 Flash-Lite)**: [https://cloud.google.com/vertex-ai/generative-ai/docs/learn/models](https://cloud.google.com/vertex-ai/generative-ai/docs/learn/models)
- **Gemini API Multimodal & Vision Guide**: [https://ai.google.dev/gemini-api/docs/vision](https://ai.google.dev/gemini-api/docs/vision)
- **Model Context Protocol (MCP) Specification**: [https://modelcontextprotocol.io/specification](https://modelcontextprotocol.io/specification)
- **Google Antigravity Customization Guide**: [https://antigravity.google/docs/skills](https://antigravity.google/docs/skills)
