# Expense Tracker: System Architecture, AI Agent & Technical Roadmap

## 1. Executive Summary & Vision

The **Expense Tracker** is a cloud-native, AI-first personal finance application. It bridges personal accounting (accounts, categories, transactions, cash flow tracking) with an **intelligent AI assistant** capable of multimodal receipt scanning, interactive bill-splitting, and natural language categorization.

### Core Tenets
1. **GCP & Firebase Standardization**: Zero external vendor friction. Auth, Database, Storage, and AI Compute live in one unified Google Cloud project.
2. **Standard Protocols (MCP & ADK)**: The AI Agent interacts with persistent user data exclusively through standard Model Context Protocol (MCP) tool endpoints.
3. **Session-Driven Interactive Artifacts**: Multimodal receipt parsing generates structured JSON artifacts in the Agent Runtime (`receipt_breakdown.json`) that render as interactive UI cards (checkboxes, split ratios) in the React frontend.
4. **Lean Microservices**: The MCP server is kept lean and stateless, executing only necessary database mutations (`get_categories`, `get_accounts`, `add_transaction`).

---

## 2. System Architecture Diagram

```mermaid
flowchart TB
    subgraph ClientLayer ["Frontend (React 19 + Vite + Firebase Hosting)"]
        UI["Web Dashboard & Chat Co-Pilot"]
        ArtifactCard["<ReceiptArtifactCard /> (Interactive Checkboxes)"]
    end

    subgraph GCPEcosystem ["Google Cloud Platform (GCP)"]
        FirebaseAuth["Firebase Auth (Google Identity Platform)"]
        Storage["Cloud Storage for Firebase (receipts/{userId}/*.jpg)"]
        Firestore["Cloud Firestore (accounts, categories, transactions)"]
        
        subgraph AgentEngine ["Vertex AI Agent Engine (Declarative Agent Runtime)"]
            AgentConfig["agent.yaml (Declarative Spec)"]
            GeminiModel["Gemini 3.7 Flash (media_resolution: high, thinking_level: low)"]
        end
        
        subgraph MCPService ["Cloud Run: Lean MCP Server"]
            MCPCore["MCP Server (TypeScript/Node.js)"]
            AuthMiddleware["Firebase Auth Token Validator"]
        end
    end

    %% Client Interactions
    UI -->|1. Sign in & get JWT| FirebaseAuth
    UI -->|2. Upload receipt image| Storage
    UI <-->|3. Stream chat & artifacts (SSE)| AgentEngine
    UI --> ArtifactCard
    
    %% Agent Interactions
    AgentEngine -->|4. Vision extraction via gs:// URI| Storage
    AgentEngine -->|5. Execute Tools over MCP| MCPCore
    MCPCore --> AuthMiddleware
    AuthMiddleware -->|6. Scoped User Queries| Firestore
```

---

## 3. Gemini Model Selection & Declarative Configuration

With Google's **Gemini 3** series on Vertex AI, we fine-tune the multimodal parameters declaratively:

```yaml
# Declarative Model Config in agent.yaml
model:
  provider: vertex_ai
  name: gemini-3.8-flash
  parameters:
    temperature: 0.1
    media_resolution: high # Maximizes OCR precision on small receipt fonts
    thinking_level: low    # Sub-second mathematical verification of line items
```

| Dimension | **Gemini 3.5 Flash-Lite** | **Gemini 3.8 Flash** (Recommended) |
| :--- | :--- | :--- |
| **Primary Strength** | Ultra-low latency & cost optimization. | Workhorse multimodal vision & controlled reasoning. |
| **Pricing** | ~\$0.25 / 1M input tokens, ~\$1.50 / 1M output | Flexible token pricing with high reasoning ROI |
| **Vision Resolution** | Standard resolution | Configurable `media_resolution` (Low, Medium, High, Ultra-High) |
| **Reasoning Control** | Standard fixed reasoning | `thinking_level` parameter (minimal, low, high) |
| **Role In Our App** | Fast fallback conversational turns | **Receipt OCR / Multimodal Line-Item Extraction** |

---

## 4. API Key Strategy, GCP APIs & Security Architecture

### 4.1 Required Google Cloud APIs
Enable all required APIs with a single CLI command:
```bash
gcloud services enable \
  aiplatform.googleapis.com \
  generativelanguage.googleapis.com \
  run.googleapis.com \
  firestore.googleapis.com \
  storage.googleapis.com \
  identitytoolkit.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  monitoring.googleapis.com \
  logging.googleapis.com \
  cloudkms.googleapis.com \
  secretmanager.googleapis.com
```

### 4.2 Backend Proxy Architecture (Auth Key on Server)
All AI calls route through our **Cloud Run MCP Server**. The developer's Gemini **Auth Key** (service-account-bound, required since September 2026) is stored securely in **Google Cloud Secret Manager** or as a Cloud Run environment variable. Users never see or handle API keys.

**Why not client-side BYOK?** Google deprecated standard API keys for Gemini in September 2026. The new Auth Keys are bound to GCP service accounts — unsuitable for consumer browser apps. A backend proxy is the only secure, future-proof pattern.

### 4.3 Per-User Usage Tracking & Weekly Throttling
Every Gemini API response includes `usageMetadata` with token counts. The MCP server captures this and writes to Firestore:

**Firestore Collection**: `users/{userId}/usage_logs`
```json
{
  "timestamp": "2026-08-26T04:20:00Z",
  "action": "receipt_scan" | "agent_chat",
  "model": "gemini-3.7-flash",
  "inputTokens": 1420,
  "outputTokens": 380,
  "totalTokens": 1800,
  "weekKey": "2026-W35"
}
```

**Firestore Document**: `users/{userId}/usage_summary/current`
```json
{
  "weekKey": "2026-W35",
  "totalTokensThisWeek": 45000,
  "agentCallsThisWeek": 12,
  "receiptScansThisWeek": 5,
  "lastUpdated": "2026-08-26T04:20:00Z"
}
```

### 4.4 Usage Limits Feature Flag
```
ENFORCE_USAGE_LIMITS=false   (default — unlimited usage for alpha/testing)
WEEKLY_TOKEN_LIMIT=500000    (threshold when enforcement is enabled)
WEEKLY_AGENT_CALL_LIMIT=100  (max agent interactions per week)
WEEKLY_RECEIPT_SCAN_LIMIT=30 (max receipt scans per week)
```

- When `ENFORCE_USAGE_LIMITS=false`: All users have unlimited agent access. Usage is still **tracked** but never blocked.
- When `ENFORCE_USAGE_LIMITS=true`: The MCP server checks `usage_summary/current` before each AI call. If a threshold is exceeded, the server returns a friendly error: *"You've reached your weekly AI usage limit. Resets every Monday."*

### 4.5 Developer Cost Monitoring
- **GCP Billing Budgets**: Email alerts at $5, $10, $50 thresholds.
- **Vertex AI Dashboard**: Real-time RPM, TPM, and error rate graphs.
- **Cloud Logging**: Structured audit trails for all AI tool invocations.

### Decision:
* **Receipt Ingestion (`receipt-parsing` skill)**: Use **`gemini-3.8-flash`** with `media_resolution="high"` and `thinking_level="low"`. Faded receipts, crumpled paper, and foreign currency symbols require precise visual grounding to prevent parsing errors.
* **General Fast Queries / Categorization**: Can fall back to **`gemini-3.5-flash-lite`** for high-throughput, low-cost conversational turns.

---

## 4. Data Models & Storage Architecture

### 4.1 Cloud Storage Pathing & Security
Receipts are uploaded directly to the user's isolated folder in Firebase Storage:
* **Path**: `receipts/{userId}/{receiptId}.jpg`
* **Internal URI**: `gs://<project-id>.firebasestorage.app/receipts/{userId}/{receiptId}.jpg`

#### `storage.rules`:
```javascript
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /receipts/{userId}/{receiptId} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
  }
}
```

### 4.2 Cloud Firestore Database Schema

```mermaid
erDiagram
    USERS ||--o{ ACCOUNTS : owns
    USERS ||--o{ CATEGORIES : owns
    USERS ||--o{ TRANSACTIONS : owns

    USERS {
        string uid PK
        string email
        string defaultCurrency "PHP"
        timestamp createdAt
    }

    ACCOUNTS {
        string id PK
        string userId FK
        string name "e.g. BPI Payroll, GCash"
        string type "bank | wallet | cash | credit"
        number balance
        string color
    }

    CATEGORIES {
        string id PK
        string userId FK
        string name "e.g. Food & Dining, Utilities"
        string type "expense | income"
        string icon
        string color
    }

    TRANSACTIONS {
        string id PK
        string userId FK
        string type "expense | income | transfer"
        number amount
        string categoryId FK
        string accountId FK
        string merchant
        string receiptUrl
        string note
        json itemizedBreakdown
        timestamp date
        timestamp createdAt
    }
```

---

## 5. Lean MCP Tool Specifications

The MCP Server exposes exactly three lean, typed tools:

### `get_categories`
* **Purpose**: Retrieves all custom and system categories for the current authenticated user.
* **Arguments**: `{ type?: "income" | "expense" | "all" }`

### `get_accounts`
* **Purpose**: Retrieves all financial accounts, cards, and e-wallets for the authenticated user.
* **Arguments**: `{}` *(No required arguments)*

### `add_transaction`
* **Purpose**: Writes a verified transaction record into Firestore.
* **Arguments**:
  ```typescript
  {
    type: "income" | "expense" | "transfer";
    amount: number;
    categoryId: string;
    accountId: string;
    date: string; // ISO format (YYYY-MM-DD)
    merchant?: string;
    note?: string;
    receiptUrl?: string;
    itemizedBreakdown?: Array<{
      name: string;
      price: number;
      proratedTotal: number;
    }>;
  }
  ```

---

## 6. Receipt Ingestion & Interactive Artifact Flow

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant App as React App (UI)
    participant Storage as Firebase Storage
    participant Agent as Antigravity Agent (Cloud Run)
    participant MCP as Lean MCP Server
    participant DB as Firestore

    User->>App: Uploads receipt image
    App->>Storage: uploadBytes() -> receipts/{userId}/{receiptId}.jpg
    App->>Agent: "Process this receipt: {gsUri}" (Session ID)

    Agent->>Agent: Gemini 3.7 Flash extracts line items & prorates taxes
    Agent->>MCP: get_categories(), get_accounts()
    MCP-->>Agent: User categories & accounts
    
    Agent-->>App: Streams response + creates `receipt_breakdown.json` Artifact
    
    App-->>User: Renders <ReceiptArtifactCard /> with interactive checkboxes
    
    User->>App: Unchecks friend's item & clicks "Confirm"
    App->>Agent: "Confirm receipt: [item_1, item_2]"
    
    Agent->>MCP: add_transaction(amount=749.76, category="Food", account="BPI", items=[...])
    MCP->>DB: Saves official transaction record
    MCP-->>Agent: Success
    Agent-->>App: "Saved ₱749.76 to BPI under Food & Dining!"
```

### `receipt_breakdown.json` Artifact Structure
```json
{
  "artifact_type": "receipt_breakdown",
  "version": "1.0",
  "merchant": "Wildflour Cafe + Bakery",
  "date": "2026-08-26",
  "currency": "PHP",
  "raw_total": 2070.00,
  "tax_and_service": 220.00,
  "suggested_account": "BPI Credit Card",
  "items": [
    {
      "id": "item_1",
      "name": "Brioche French Toast",
      "price": 480.00,
      "prorated_total": 537.14,
      "is_selected": true,
      "category": "Food & Dining"
    },
    {
      "id": "item_2",
      "name": "Flat White Coffee",
      "price": 190.00,
      "prorated_total": 212.62,
      "is_selected": true,
      "category": "Coffee & Drinks"
    },
    {
      "id": "item_3",
      "name": "Steak Frites (Friend's Order)",
      "price": 1180.00,
      "prorated_total": 1320.24,
      "is_selected": false,
      "category": "Food & Dining"
    }
  ]
}
```

---

## 7. Master Phased Implementation Roadmap

```mermaid
gantt
    title Complete Development Roadmap
    dateFormat  YYYY-MM-DD

    section Milestone 1: Database & Core Foundation
    Dynamic Accounts & Categories in Firestore :m1_1, 2026-09-01, 3d
    Update Firestore & Storage Security Rules  :m1_2, after m1_1, 2d
    Complete Transaction CRUD (Edit/Delete)    :m1_3, after m1_2, 3d

    section Milestone 2: Lean MCP Server (Cloud Run)
    Scaffold TypeScript MCP Server on Cloud Run :m2_1, after m1_3, 3d
    Firebase Auth JWT Verification Middleware   :m2_2, after m2_1, 2d
    Implement get_categories, get_accounts, add_transaction :m2_3, after m2_2, 3d

    section Milestone 3: Antigravity Agent & Skills
    Configure Antigravity Agent Runtime        :m3_1, after m2_3, 2d
    Create receipt-parsing Skill with Gemini 3.7 Flash :m3_2, after m3_1, 3d
    Wire MCP Tools to Agent Runtime            :m3_3, after m3_2, 2d

    section Milestone 4: Frontend UI & Interactive Artifacts
    Firebase Storage Receipt Upload Flow       :m4_1, after m3_3, 2d
    Build <ReceiptArtifactCard /> UI Component :m4_2, after m4_1, 4d
    Build Streaming Chat Co-Pilot Drawer       :m4_3, after m4_2, 3d
    End-to-End Testing & Polish               :m4_4, after m4_3, 3d
```
