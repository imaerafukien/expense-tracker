# ADK 2.0 Technical Architecture & V2 Roadmap

This document outlines the evolutionary technical roadmap for the Google Agent Development Kit (ADK 2.0) implementation in the Expense Tracker platform. It specifies how V1 design decisions (such as `InMemorySessionService` and separate Receipt OCR) transition smoothly into V2 production-grade patterns.

---

## 1. Architectural Evolution: V1 vs. V2

| Dimension | V1 (Immediate Foundation) | V2 (Production Scaling) |
| :--- | :--- | :--- |
| **Session Persistence** | `InMemorySessionService` | Custom `FirestoreSessionService` (or `DatabaseSessionService`) |
| **Memory Layer** | `InMemoryMemoryService` | `VertexAiRagMemoryService` / Vertex AI Memory Bank |
| **Receipt OCR Integration**| Dedicated `/api/parse-receipt` endpoint | Reusable `parse_receipt` ADK tool & workflow node |
| **Transport** | MCP Streamable HTTP `/mcp` + Chunked `/api/chat` | Bidirectional Live API / Streamable HTTP duplex |
| **Declarative Config** | File-watched `config/` directory | Remote Config / Cloud Storage synchronization |
| **Observability** | `LoggingPlugin` + GCP OpenTelemetry exporters | Cloud Trace + BigQuery event-sourcing analytics |

---

## 2. Session Persistence: V1 Implementation & V2 Options

### V1 Approach
In V1, the agent runtime initializes with `InMemorySessionService`.
- **Advantages**: Zero cloud infrastructure dependencies, ultra-fast latency (<1ms access), instant local dev experience.
- **Constraints**: Session history resets if the Cloud Run container restarts or scales to zero.

### V2 Persistence Options Evaluated

#### Option A: Custom `FirestoreSessionService` (Recommended for V2)
Since the Expense Tracker already uses Google Cloud Firestore for its primary ledger, implementing a custom `FirestoreSessionService` extending ADK's `BaseSessionService` provides natural native storage without extra infrastructure.

*Implementation Blueprint:*
```typescript
import { BaseSessionService, type Session, type Event, type AppendEventRequest } from '@google/adk';
import { db } from '../services/firebase.js'; // Existing Firestore instance

export class FirestoreSessionService extends BaseSessionService {
    private collectionName = 'agent_sessions';

    async getSession(params: { appName: string; userId: string; sessionId: string }): Promise<Session | undefined> {
        const docRef = db.collection('users').doc(params.userId)
                         .collection(this.collectionName).doc(params.sessionId);
        const snap = await docRef.get();
        if (!snap.exists) return undefined;
        return snap.data() as Session;
    }

    async appendEvent(params: AppendEventRequest): Promise<void> {
        const { appName, userId, sessionId, event } = params;
        const docRef = db.collection('users').doc(userId)
                         .collection(this.collectionName).doc(sessionId);
        
        await db.runTransaction(async (tx) => {
            const snap = await tx.get(docRef);
            if (!snap.exists) {
                tx.set(docRef, {
                    id: sessionId,
                    appName,
                    userId,
                    events: [event],
                    state: {},
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
            } else {
                const data = snap.data()!;
                const events = data.events || [];
                events.push(event);
                tx.update(docRef, {
                    events,
                    state: { ...data.state, ...(event.actions?.stateDelta || {}) },
                    updatedAt: Date.now()
                });
            }
        });
    }
}
```

#### Option B: Built-in `DatabaseSessionService` (Cloud SQL / Postgres)
`@google/adk` ships with `DatabaseSessionService` powered by MikroORM, supporting PostgreSQL, MySQL, MariaDB, and SQLite.
- **Best For**: Multi-service enterprise setups where relational ACID consistency across microservices is required.
- **Cost**: Requires provisioning a Cloud SQL instance ($15–$50/mo minimum).

#### Option C: `VertexAiSessionService`
Managed agent session persistence provided by Vertex AI Agent Engine.
- **Best For**: Fully serverless enterprise workloads running natively inside Google Cloud Vertex AI infrastructure.

---

## 3. Receipt OCR: Standalone Endpoint vs. ADK Tool Transformation

### V1 Approach
The current `/api/parse-receipt` endpoint calls Gemini multimodal vision directly (`@google/genai`) and returns a structured JSON payload conforming to `ReceiptBreakdownSchema`.
- **Reasoning**: Receipt parsing is an explicit, user-initiated action (uploading an image file). Isolating it keeps the chat agent lean and avoids passing large image payloads through conversational context.

### V2 Transformation: Exposing OCR as an ADK Tool
To make Receipt OCR callable by the copilot (e.g., user says: *"Here's a receipt from my photo gallery, please read it and add it"*), we wrap the existing `parseReceiptWithGemini` logic into a standard ADK `FunctionTool`.

```typescript
// mcp-server/src/agent/tools/receiptTool.ts
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { parseReceiptWithGemini } from '../../services/gemini.js';

export const ParseReceiptSchema = z.object({
    imageBase64: z.string().describe('Base64-encoded image string of the receipt'),
    mimeType: z.string().default('image/jpeg').describe('MIME type of the receipt image')
});

export const parseReceiptTool = new FunctionTool({
    name: 'parse_receipt_image',
    description: 'Extracts itemized merchant, line items, taxes, and grand total from a receipt image.',
    parameters: ParseReceiptSchema,
    execute: async (args, toolContext) => {
        const userId = toolContext.state.get('userId') as string;
        const breakdown = await parseReceiptWithGemini(args.imageBase64, args.mimeType);
        
        // Save the parsed breakdown into session state for subsequent multi-turn adjustments
        toolContext.state.set('active_receipt_breakdown', breakdown);
        
        return {
            merchant: breakdown.merchant,
            date: breakdown.date,
            total: breakdown.total,
            itemCount: breakdown.items.length,
            currency: breakdown.currency
        };
    }
});
```

### Shared Engine Pattern
By maintaining `services/gemini.ts` as the pure OCR processing engine:
1. **The REST endpoint (`POST /api/parse-receipt`)** calls `parseReceiptWithGemini(base64, mimeType)` directly for the web UI upload button.
2. **The ADK Tool (`parseReceiptTool`)** wraps the exact same function for conversational image processing.
Both pathways share 100% of the extraction logic, Zod validation schemas, and error handling.

---

## 4. Long-Term Semantic Memory (V2 Roadmap)

In V2, user preferences and spending habits are remembered across sessions using vector embeddings:

```
User: "Log my lunch at Wildflour."
  │
  ▼
[Memory Retrieval: query="Wildflour"]
  │
  ├─ Found Memory: "User always pays for Wildflour with BPI Credit Card and categorizes as Food & Dining."
  ▼
Agent: "Logged ₱850 for Wildflour under Food & Dining using your BPI Credit Card. Correct?"
```

- **Dev/Staging**: `InMemoryMemoryService` with synthetic memory seeding.
- **Production**: `VertexAiRagMemoryService` indexing past verified transactions and merchant associations into a Vertex AI vector index.

---

## 5. Security Invariant: The 5-Layer Defense

```
[Layer 0: Edge/Network] ── Express IP sliding-window rate limit & 5MB payload clamp
         │
[Layer 1: Input Hook]   ── BasePlugin.onUserMessage: PII redaction & sanitization
         │
[Layer 2: Guardrail]    ── InputGuardNode: Regex matching (jailbreaks, script injection) [₱0 cost]
         │
[Layer 3: Model]        ── Gemini safetySettings: HarmBlockThreshold.BLOCK_LOW_AND_ABOVE
         │
[Layer 4: Tool Policy]  ── SecurityPlugin + PolicyEngine: ₱5,000 HITL gate & positive amount rule
         │
[Layer 5: Post-Action]  ── ReflectAndRetryPlugin: Self-healing error recovery loop
```

This defense-in-depth architecture ensures that malicious or malformed inputs are rejected at the cheapest possible layer before consuming model inference budget.
