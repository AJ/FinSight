import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render } from "@testing-library/react";
import { TotalOutstandingWidget } from "@/components/creditCard/TotalOutstandingWidget";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { makeStmt } from './balanceFixtures';

const INR = { code: "INR", symbol: "₹", name: "Indian Rupee" };

describe("TotalOutstandingWidget", () => {
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 3, 20, 12) });
    localStorage.clear();
    useSettingsStore.setState({ currency: INR, llmProvider: "ollama", llmServerUrl: "", llmModel: null });
  });

  it('keeps the earlier bill when a later timestamp today is still in the future', () => {
    useCreditCardStore.setState({ statements: [
      makeStmt({ statementDate: new Date(2026, 3, 20, 6), totalDue: 1000 }),
      makeStmt({ id: 'later', statementDate: new Date(2026, 3, 20, 18), totalDue: 3000 }),
    ] });
    const view = render(<TotalOutstandingWidget />);
    expect(view.getByLabelText('Outstanding amount').textContent).toBe('₹1,000');
    expect(view.getByText(/Future-dated statements/)).toBeTruthy();
  });

  it('does not report zero debt when every statement is in the future', () => {
    useCreditCardStore.setState({ statements: [makeStmt({ statementDate: new Date(2026, 3, 21) })] });
    const view = render(<TotalOutstandingWidget />);
    expect(view.getByLabelText('Outstanding amount').textContent).toBe('Unavailable');
  });

  it("two cards → total = sum, with a per-card breakdown line", () => {
    useCreditCardStore.setState({
      statements: [
        makeStmt({ totalDue: 3000 }),
        makeStmt({ id: "amex", cardIssuer: "Amex", cardLastFour: "5678", totalDue: 2000 }),
      ],
    });
    const { container } = render(<TotalOutstandingWidget />);
    expect(container.textContent).toContain(formatCurrency(5000, INR, false));
    // Breakdown joins each card's outstanding with " + ".
    expect(container.textContent).toContain(
      `${formatCurrency(3000, INR, false)} + ${formatCurrency(2000, INR, false)}`,
    );
  });

  it("one card → total shown, no breakdown line", () => {
    useCreditCardStore.setState({ statements: [makeStmt({ totalDue: 7500 })] });
    const { container } = render(<TotalOutstandingWidget />);
    expect(container.textContent).toContain(formatCurrency(7500, INR, false));
    expect(container.textContent).not.toContain(" + ");
  });

  it("a paid card contributes 0 and is omitted from the breakdown", () => {
    useCreditCardStore.setState({
      statements: [
        makeStmt({ totalDue: 3000 }),
        makeStmt({ id: "paid", cardIssuer: "Amex", cardLastFour: "5678", totalDue: 9999, isPaid: true }),
      ],
    });
    const { container } = render(<TotalOutstandingWidget />);
    expect(container.textContent).toContain(formatCurrency(3000, INR, false));
    expect(container.textContent).not.toContain(formatCurrency(9999, INR, false));
  });

  it("no cards → renders nothing", () => {
    useCreditCardStore.setState({ statements: [] });
    const { container } = render(<TotalOutstandingWidget />);
    expect(container.firstChild).toBeNull();
  });
});
