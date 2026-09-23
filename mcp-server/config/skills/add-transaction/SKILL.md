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

If any parameter is missing or ambiguous, ask the user for clarification before calling `add_transaction`.

## 2. Flexible Categorization & Custom Categories
Users are free to use new or custom categories (e.g., "Freelance / Gig", "Side Hustle", "Pet Care", "Tech Subscriptions").
- The `add_transaction` tool automatically registers and creates any new category in the user's account.
- **Never reject or refuse a transaction** simply because the requested category is not in `get_categories`. Use the user's requested category directly!
- If the user explicitly asks to create a category without logging a transaction, use `create_category`.

## 3. High-Value Transaction Confirmation Threshold
Transactions equal to or exceeding the policy threshold (default ₱25,000) require **explicit human-in-the-loop confirmation** before persisting to the database.

### Workflow:
1. **Unconfirmed Request**: When a user asks to record a transaction that meets or exceeds the threshold (e.g., ₱30,000):
   - Do **NOT** invoke `add_transaction` immediately.
   - Summarize the transaction parameters clearly for the user:
     - Type (Income / Expense / Transfer)
     - Amount (with ₱ symbol)
     - Account
     - Category
     - Date
   - Ask the user to explicitly confirm before proceeding.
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
