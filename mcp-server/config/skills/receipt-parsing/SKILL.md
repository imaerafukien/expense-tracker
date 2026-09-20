---
name: receipt-parsing
description: Multimodal receipt OCR, itemized extraction, and structured transaction data using Gemini multimodal vision.
---

# Receipt Parsing Skill

This skill provides comprehensive instructions for extracting itemized transactions from physical and digital receipts.

## Objectives
1. **High-Precision OCR**: Extract merchant name, date, currency, line items, discounts, taxes, service charges, and total amount.
2. **Item-Level Disambiguation**: Review individual line items and record only items the user actually paid for.
3. **Category Inference**: Intelligently map each line item to the user's configured categories.
