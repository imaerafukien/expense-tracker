# 💰 Expense Tracker & AI Co-Pilot

A cloud-native, AI-first personal finance platform and double-entry accounting engine. Built with **React 19**, **TypeScript**, **Google Gemini**, and **Firebase**, deployed to **Google Cloud Run** and **Firebase Hosting**.

[![CI Quality Checks](https://github.com/imaerafukien/expense-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/imaerafukien/expense-tracker/actions/workflows/ci.yml)

---

## 🌟 Key Features

### 1. Multimodal Receipt OCR & Bill-Splitting Co-Pilot
* **Gemini 2.5 / 3.8 Flash Engine**: Extracts itemized line items, merchant, tax, tip, service charges, discounts, and date from receipt photos (JPG, PNG, WebP, HEIC).
* **Proportional Math ($k$-factor)**: Fairly prorates taxes, discounts, and tips across individual line items.
* **Accounts Receivable Integration**: Deselecting items consumed by friends automatically calculates their share and updates their balance in the **Debt Tracker**.
* **Modern File System Access API Lock (`showOpenFilePicker`)**: 
  * Unlike standard fire-and-forget file inputs, uses Chrome/Edge's native promise-based file picker.
  * Strictly pauses drag-and-drop while the OS file dialog is active, preventing focus glitches and mid-drag race conditions.
  * Gracefully falls back to hidden `<input type="file">` on non-Chromium browsers.
* **Storage Quota & Auto-Purge Management**: Automatically checks receipt photo storage limits and provides a 1-click auto-purge for the 5 oldest receipt photos while permanently preserving transaction breakdown data.

### 2. Category Intelligence & Bulk Assignment
* **Inline Category Picker**: Search existing categories or create and save new categories directly from receipt rows without losing modal state.
* **Smart Bulk Suggestions**: Automatically scans receipt line items for common semantic tokens (e.g., "Latte", "Matcha", "Coffee") and suggests applying categories in bulk.

### 3. Global Drag-and-Drop
* **Window-Wide Dropzone**: Drag receipts from your desktop or folder anywhere into the browser to instantly open the scanner.
* **Default Navigation Prevention**: Intercepts unhandled browser dragover/drop events so files never accidentally navigate away from the application.

### 4. Double-Entry Accounting Core
* **Atomic Ledger Updates**: Powered by Firestore `runTransaction()` blocks for atomic debit/credit balancing.
* **Account Hierarchy**: Supports Banks, E-Wallets, Cash, Credit Card Liabilities, and Investments.
* **Liability Tracking**: Credit card charges accumulate liabilities; payments from bank accounts clear liabilities, preventing cash-flow distortion.
* **Financial Statements**: Monthly and yearly GAAP-aligned Income Statements, Balance Sheets, and Debt Ledgers.

### 5. Google ADK 2.0 MCP Backend
* **Declarative AI Agent**: Built using Google Cloud Agent Development Kit (`LlmAgent`) in Node.js/TypeScript.
* **Evaluations Suite**: Automated 6-scenario evaluation suite (`npm run evals`) validating tool calling, transaction logging, and policy compliance.
* **Cloud Run Deployment**: Containerized microservice running on Google Cloud Run with strict Firebase Auth token validation.

---

## 🏗️ Architecture & Tech Stack

```mermaid
flowchart TD
    subgraph Client ["Frontend (React 19 + TypeScript + Vite)"]
        UI["Modern Glassmorphism UI"]
        Dropzone["File Picker & Global Drag-Drop"]
        Contexts["Auth, FinancialData & Period Contexts"]
    end

    subgraph Firebase ["Firebase Managed Services"]
        Auth["Firebase Authentication (Bearer JWT)"]
        Firestore["Cloud Firestore (staging-db / default)"]
        Storage["Cloud Storage (Receipt Photos)"]
        Hosting["Firebase Hosting (CDN)"]
    end

    subgraph Backend ["Cloud Run MCP Server"]
        MCP["Express + Model Context Protocol Server"]
        ADK["Google ADK 2.0 LlmAgent"]
        Gemini["Google Gemini 2.5 / 3.8 Flash (Vertex AI)"]
    end

    Client -->|Static Assets| Hosting
    Client -->|User Auth| Auth
    Client -->|Realtime Subscriptions| Firestore
    Client -->|Upload Photos| Storage
    Client -->|Parse Receipts & AI Copilot| MCP
    MCP -->|Verify Tokens| Auth
    MCP -->|AI Inferences| Gemini
    MCP -->|Read / Write Ledger| Firestore
```

---

## 🚀 Getting Started

### Prerequisites
* **Node.js**: v20 or higher
* **Firebase CLI**: `npm install -g firebase-tools`
* **Google Cloud SDK (`gcloud`)**: authenticated with Vertex AI permissions

### 1. Clone & Install
```bash
# Clone the repository
git clone https://github.com/imaerafukien/expense-tracker.git
cd expense-tracker

# Install frontend dependencies
npm install

# Install MCP server dependencies
cd mcp-server
npm install
cd ..
```

### 2. Environment Configuration
Create `.env.local` in the project root:
```env
VITE_FIREBASE_API_KEY=your_api_key
VITE_FIREBASE_AUTH_DOMAIN=meowie-accounts-b85ee.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=meowie-accounts-b85ee
VITE_FIREBASE_STORAGE_BUCKET=meowie-accounts-b85ee.appspot.com
VITE_FIREBASE_MESSAGING_SENDER_ID=804561817441
VITE_FIREBASE_APP_ID=1:804561817441:web:ca4dae4b2d5f0e340cfd88
VITE_USE_FIREBASE_EMULATOR=false
VITE_MCP_SERVER_URL=https://expense-tracker-mcp-staging-hdfzn32zha-uc.a.run.app
```

Create `mcp-server/.env`:
```env
PORT=8080
GOOGLE_CLOUD_PROJECT=meowie-accounts-b85ee
GOOGLE_CLOUD_LOCATION=global
NODE_ENV=development
```

### 3. Local Development (3 Services)
```bash
# Terminal 1: Firebase Local Emulators
npm run emulators

# Terminal 2: MCP Backend Server
cd mcp-server
npm run dev

# Terminal 3: Vite React Frontend
npm run dev
```

---

## 🧪 Quality Assurance & CI/CD

We enforce strict quality checks across the entire codebase to maintain zero lint or type errors:

```bash
# Run full repository linting and TypeScript checks
npm run check-all

# Run backend MCP evaluations
cd mcp-server && npm run evals
```

* **Git Hooks**: Pre-commit hook powered by **Husky** and **lint-staged** automatically validates and formats staged files before commit.
* **GitHub Actions**: Automated CI runs `npm run check-all` on every push and pull request.

---

## 🚢 Deployment

Deployments are automated through [`deploy.ps1`](./deploy.ps1), which securely isolates environments and protects local development configs:

```powershell
# Deploy to Staging (staging-db + staging Cloud Run + staging hosting channel)
.\deploy.ps1 -Environment staging

# Deploy to Production (live Cloud Run + production Firestore + live Firebase Hosting)
.\deploy.ps1 -Environment prod
```

* **Live Production App**: [https://meowie-accounts-b85ee.web.app](https://meowie-accounts-b85ee.web.app)
* **Staging Channel**: [https://meowie-accounts-b85ee--staging-kic28ltb.web.app](https://meowie-accounts-b85ee--staging-kic28ltb.web.app)
