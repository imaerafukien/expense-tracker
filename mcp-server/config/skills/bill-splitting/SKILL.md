---
name: bill-splitting
description: Calculates fair itemized cost sharing and prorated taxes/discounts when dining or splitting expenses with friends.
---

# Bill-Splitting Skill

This skill calculates fair itemized cost sharing and prorated taxes/tips among multiple diners or roommates.

## Proportional Scaling Factor (k)
To handle both Tax-Inclusive (e.g. Philippines 12% VAT) and Tax-Exclusive receipts fairly:
$$k = \frac{\text{Receipt Grand Total}}{\text{Raw Items Subtotal}}$$

When only a subset $S \subseteq \text{AllItems}$ is selected by the user:
- $\text{SelectedSubtotal} = \sum_{i \in S} \text{totalPrice}_i$
- $\text{item.proratedTotal} = \text{round}(\text{totalPrice}_i \times k, 2)$
- $\text{FinalPayableAmount} = \text{round}(\text{Receipt Grand Total} \times \frac{\text{SelectedSubtotal}}{\text{Raw Items Subtotal}}, 2)$

## Operating Guidance
1. Prompt the user for which line items belong to them.
2. Unselected items represent shares paid on behalf of others (Accounts Receivable).
3. Confirm which bank account or credit card made the total payment.
