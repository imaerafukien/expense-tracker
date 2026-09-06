---
name: receipt-parsing
description: Multimodal receipt OCR, itemized extraction, bill-splitting disambiguation, and prorated cost calculation using Gemini 3.8 Flash.
---

# Receipt Parsing & Bill-Splitting Skill

This skill provides comprehensive instructions for extracting itemized transactions from physical and digital receipts using Gemini 3.8 Flash multimodal vision.

## 1. Objectives

1. **High-Precision OCR**: Extract merchant name, date, currency, line items, discounts, taxes, service charges, and total amount.
2. **Item-Level Disambiguation**: Enable users to review individual line items, deselect shared or reimbursed items, and record only the items they actually paid for.
3. **Prorated Tax & Service Charge Calculation**: If a user only selects 2 out of 5 items on a receipt, automatically prorate the tax and service charges proportionally across the selected items.
4. **Category Inference**: Intelligently map each line item to the user's configured categories (e.g. food items to "Food & Dining", gas to "Transportation").

---

## 2. Receipt Breakdown JSON Schema (`receipt_breakdown.json`)

When an image is ingested, the agent must output a structured JSON artifact matching this schema:

```json
{
  "merchant": "Greenbelt Coffee Co.",
  "date": "2026-09-06",
  "currency": "PHP",
  "subtotal": 520.00,
  "tax": 62.40,
  "serviceCharge": 26.00,
  "discount": 0.00,
  "total": 608.40,
  "items": [
    {
      "id": "item-1",
      "name": "Iced Spanish Latte",
      "quantity": 1,
      "unitPrice": 190.00,
      "totalPrice": 190.00,
      "suggestedCategory": "Food & Dining",
      "selected": true
    },
    {
      "id": "item-2",
      "name": "Caramel Macchiato",
      "quantity": 1,
      "unitPrice": 180.00,
      "totalPrice": 180.00,
      "suggestedCategory": "Food & Dining",
      "selected": true
    },
    {
      "id": "item-3",
      "name": "Blueberry Cheesecake",
      "quantity": 1,
      "unitPrice": 150.00,
      "totalPrice": 150.00,
      "suggestedCategory": "Food & Dining",
      "selected": true
    }
  ],
  "confidenceScore": 0.96
}
```

---

## 3. Proration Formula for Bill-Splitting

To handle both **Tax-Inclusive** (Philippines BIR 12% VAT, UK/EU VAT, Australia GST) and **Tax-Exclusive** (US, Canada) receipts without double-counting taxes or dropping discounts, the system applies the **Proportional Scaling Factor ($k$)**:

$$k = \frac{\text{Receipt Grand Total}}{\text{Raw Items Subtotal}}$$

When only a subset $S \subseteq \text{AllItems}$ is selected by the user:

$$\text{SelectedSubtotal} = \sum_{i \in S} \text{totalPrice}_i$$

Each individual line item carries its exact fair share of discounts, taxes, and service charges into the database:

$$\text{item.proratedTotal} = \text{round}(\text{totalPrice}_i \times k, 2)$$

The final payable share is anchored directly to what was actually charged:

$$\text{FinalPayableAmount} = \text{round}(\text{Receipt Grand Total} \times \frac{\text{SelectedSubtotal}}{\text{Raw Items Subtotal}}, 2)$$

> **The Golden Invariant:** If a user selects 100% of items, $\text{FinalPayableAmount} \equiv \text{Receipt Grand Total}$. Furthermore, $\sum_{i \in S} \text{item.proratedTotal} \equiv \text{FinalPayableAmount}$ to the exact cent.


---

## 4. Conversation & Disambiguation Guidelines

When presenting the parsed receipt to the user:
1. Greet the user with the identified merchant, date, and grand total.
2. Ask: *"Did you pay for the entire bill, or are you splitting this with friends?"*
3. Provide the itemized checkbox list so the user can check/uncheck specific items.
4. Once the user confirms their selection, ask which account/wallet was used (*e.g. BPI Personal, GCash, Cash on Hand*), then invoke the `add_transaction` tool with the calculated final amount.

---

## 5. Official References

- **Google Cloud Vertex AI Multimodal Reference**: [https://cloud.google.com/vertex-ai/docs/generative-ai/multimodal/overview](https://cloud.google.com/vertex-ai/docs/generative-ai/multimodal/overview)
- **Gemini Structured Outputs Guide**: [https://ai.google.dev/gemini-api/docs/structured-output](https://ai.google.dev/gemini-api/docs/structured-output)
