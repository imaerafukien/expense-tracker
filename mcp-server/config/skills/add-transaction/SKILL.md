---
name: add-transaction
description: Guidance for creating and recording financial transactions safely, including field validation, flexible/custom categories, account liabilities vs assets, and high-value confirmation thresholds.
---

# Add Transaction Skill

This skill governs the safe execution of financial ledger entries via the `add_transaction` tool.

## 1. Required Parameters
Never record a transaction with incomplete or assumed information. You must have:
- `amount`: Strictly positive number (> 0).
- `account`: Valid payment account or wallet (e.g. BPI Personal, GCash, Maya, Cash on Hand).
- `category`: Matching category or custom category.
- `date`: ISO date YYYY-MM-DD.
- `type`: 'income', 'expense', or 'transfer'.

If any parameter is missing or ambiguous:
- First call `get_accounts` and `get_categories`.
- **Scenario A (Category match + Default account `isDefault: true` exists)**: If the user omitted the account (or category) and a clearly matching existing category AND a default leaf account (`isDefault: true`) both exist, invoke `add_transaction` with the matched category, the default leaf account, and `confirmed: false` so it stages for confirmation, and ask: *"I can add that to your transactions, in the [Category] category, expense paid via your default account - [Account], please confirm"*. When the user confirms (e.g., *"Sure!"*, *"Yes"*), call `add_transaction` with `confirmed: true`.
- **Scenario B (Missing category match or no default account)**: If no relevant category exists in `get_categories`, or if the user omitted the account and no account has `isDefault: true` in `get_accounts`, do **not** call `add_transaction`. Ask the user which category to use (or if they want to create a new one) and which account to charge. Once they reply with the category and account, call `add_transaction` with `confirmed: true`.

## 2. Category Matching, Disambiguation & Custom Categories
Before recording a transaction, always check existing categories to ensure clean accounting:

1. **Exact or Case-Insensitive Match**:
   - If the user specifies an existing category name directly or with different casing (e.g., "food & dining" -> "Food & Dining", "transportation" -> "Transportation"), use the existing category directly.

2. **Similar Term, Synonym, or Abbreviation (Clarification Required)**:
   - If the user provides a category name that is a shortened term, abbreviation, slang, or synonym for an existing category (e.g., "transpo" or "gas" for "Transportation", "groceries" or "lunch" for "Food & Dining", "electric bill" or "utilities" for "Utilities & Bills", "rent" for "Housing & Rent"):
     - **Do NOT immediately record the transaction or create a duplicate category.**
     - **Ask the user for clarification first**: Point out that the existing category exists and ask if they would like to use it (e.g., *"I noticed you have an existing 'Transportation' category. Would you like me to record this under 'Transportation', or would you prefer creating a new 'Transpo' category?"*).
     - When the user confirms (e.g. "yes", "use transportation", "sure"), proceed by calling `add_transaction` with the existing category name ("Transportation").
     - If the user explicitly insists on the new term (e.g. "no, create Transpo"), only then proceed with the custom category and set `confirmed: true`.

3. **Truly Novel / Custom Categories**:
   - Users are free to introduce new categories (e.g., "Freelance / Gig", "Pet Care", "Tech Subscriptions") when no similar existing category exists.
   - The `add_transaction` tool automatically registers and creates any new category in the user's account.
   - If the user explicitly asks to create a category without logging a transaction, use `create_category`.

## 3. High-Value Transaction Confirmation Threshold
Transactions equal to or exceeding the policy threshold (default ₱25,000) require **explicit human-in-the-loop confirmation** before persisting to the database.

### Workflow:
1. **Unconfirmed Request**: When a user asks to record a transaction that meets or exceeds the threshold (e.g., ₱30,000):
   - Invoke `add_transaction` with all verified parameters and set `confirmed: false` (or omit `confirmed`).
   - The system safety guardrail will automatically intercept and block immediate database persistence, staging the transaction in Firestore for human confirmation.
   - Summarize the transaction parameters clearly for the user:
     - Type (Income / Expense / Transfer)
     - Amount (with ₱ symbol)
     - Account
     - Category
     - Date
   - Ask the user to confirm via the interactive UI confirmation card or chat response.
2. **User Confirmation**: When the user explicitly confirms (e.g., "yes", "confirm", "approve", "can i approve that", "please proceed"):
   - Invoke `add_transaction` with all verified parameters and set `confirmed: true`.
   - Inform the user that the transaction has been successfully approved and recorded.
3. **User Rejection**: If the user declines (e.g., "no", "cancel", "stop"):
   - Acknowledge the cancellation and do not record the transaction.

## 4. Account Classification Gotchas
- **Assets** (Bank, Digital Wallets, Cash):
  - Income increases balance.
  - Expense decreases balance.
- **Liabilities** (Credit Cards):
  - Expense increases debt / balance owed.
  - Payment or income decreases debt.
