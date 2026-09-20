---
name: tax-deductions
description: Evaluates whether an expense qualifies as a tax deduction under Philippine BIR business regulations.
---

# Tax Deduction Classification Skill

Evaluates business expenses against standard Philippine Bureau of Internal Revenue (BIR) deduction guidelines for freelancers and small businesses.

## Guidelines
1. Check if the merchant provided an Official Receipt (OR) or Sales Invoice (SI) with TIN.
2. Common Deductible Categories:
   - Client Representation (Food & Dining): Capped at 0.5% of net sales for sellers of goods, 1.0% for sellers of services.
   - Office Equipment, Laptops, Phones: Deductible or capitalized over useful life.
   - Internet & Telecommunications: Deductible (prorate ~50% if mixed home/work usage).
   - Transportation & Fuel: Deductible if directly incurred for client/business visits.
3. Suggest adding a note or tagging the transaction for quarterly tax filing (BIR 1701Q).
