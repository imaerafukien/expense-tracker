# Investment Requests, Multi-Broker Lots & ROI Analytics

The Investment Portfolio (/investments) tracks multi-asset sub-ledgers, institution allocations, and true annualized performance.

## Sub-features
- investments-category-edit: Rename or recolor investment categories with atomic holding cascade.
- investments-multi-broker: Allocate asset quantities across multiple brokers with proportional calculation.
- investments-roi-xirr: Display Simple ROI and Annualized XIRR with 30-day unlock guards.
- investments-financing-flow: Exclude capital contributions from living expenses in Insights.

## Driving it with chrome-devtools-mcp
Preconditions:
- User is signed in at http://localhost:5173/investments.

1. **Category Inline Edit**:
   - Click "Manage Categories", click the edit pencil on a category, update name to "Equities & PSE", select swatch color, and click save.
   - Confirm holding cards immediately reflect the updated category name.
2. **Multi-Broker Allocation**:
   - Click "Add Holding", enter name "Bitcoin", total units "0.1", total invested "300000".
   - Open Multi-Broker section, add "Coins.ph" (150000) and "Binance" (150000). Click "Auto-Split Shares".
   - Confirm Coins.ph and Binance each display 0.05 BTC. Save holding.
3. **Log Contribution with Leaf Account**:
   - Click "+ Log Contribution", select amount 10000, select checking account.
   - Confirm holding cost basis and current value update to 310000.
4. **Insights Verification**:
   - Navigate to /insights. Confirm Income Statement total living expenses did not increase by 10000 (correctly classified as financing flow).
5. **Proof**:
   - Save artifacts/verify-expense-tracker/investments/portfolio-xirr.png.
