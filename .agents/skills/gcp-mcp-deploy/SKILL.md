---
name: gcp-mcp-deploy
description: Runbook for implementing, securing, and deploying Node.js/TypeScript Model Context Protocol (MCP) servers to Google Cloud Run with Firebase Auth.
---

# Google Cloud Run MCP Server Deployment Guide

This skill covers the architecture and deployment of lean TypeScript MCP servers on Google Cloud Run.

## 1. Architecture Overview

- **Protocol**: Model Context Protocol (MCP) using Server-Sent Events (SSE) or stdio.
- **Runtime**: Node.js 20+ on Google Cloud Run (Serverless).
- **Authentication**: `firebase-admin` JWT verification middleware.

## 2. Authentication Middleware Pattern

All MCP tool invocations receive the client's `Authorization: Bearer <ID_TOKEN>`:

```typescript
import { getAuth } from 'firebase-admin/auth';
import { Request, Response, NextFunction } from 'express';

export async function authenticateFirebaseUser(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or malformed Authorization header' });
  }

  const token = authHeader.split('Bearer ')[1];
  try {
    const decodedToken = await getAuth().verifyIdToken(token);
    req.user = decodedToken; // Contains uid, email, etc.
    next();
  } catch (error) {
    return res.status(403).json({ error: 'Invalid or expired Firebase Auth token' });
  }
}
```

## 3. Lean Tools Implementation Pattern

Every tool query is automatically scoped to `req.user.uid`:

```typescript
// Example: get_categories tool
server.tool(
  'get_categories',
  'Fetch categories for the authenticated user',
  { type: z.enum(['income', 'expense', 'all']).optional() },
  async ({ type }, { requestContext }) => {
    const userId = requestContext.userId;
    const snapshot = await db.collection('users').doc(userId).collection('categories').get();
    return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  }
);
```

## 4. Cloud Run Deployment Command

```bash
gcloud run deploy expense-tracker-mcp \
  --source . \
  --platform managed \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars GOOGLE_CLOUD_PROJECT=<PROJECT_ID>
```

---

## 5. Official Documentation References

- **Google Cloud Run Documentation**: [https://cloud.google.com/run/docs](https://cloud.google.com/run/docs)
- **Deploying to Cloud Run**: [https://cloud.google.com/run/docs/deploying](https://cloud.google.com/run/docs/deploying)
- **Firebase Admin SDK Auth Token Verification**: [https://firebase.google.com/docs/auth/admin/verify-id-tokens](https://firebase.google.com/docs/auth/admin/verify-id-tokens)
- **Official Google Cloud MCP Server (`googleapis/gcloud-mcp`)**: [https://github.com/googleapis/gcloud-mcp](https://github.com/googleapis/gcloud-mcp)
- **Model Context Protocol TypeScript SDK**: [https://github.com/modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)
