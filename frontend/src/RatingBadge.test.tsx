import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { RatingBadge } from "./RatingBadge";

afterEach(cleanup);

describe("RatingBadge", () => {
  it.each([[4.85, "4,85/5"], [4.856, "4,86/5"], [4.7, "4,7/5"], [4.701, "4,7/5"], [3.125, "3,13/5"], [5, "5/5"], [1, "1/5"], [0, "0/5"]])("formats %s without padding or a rating threshold", (value, expected) => {
    const { container, getByText } = render(<RatingBadge value={value} />);
    expect(getByText(expected).className).toBe("rating-value");
    expect(getByText("Рейтинг")).toBeTruthy();
    expect(container.querySelector(".rating-crown, .rating-capsule, .gold")).toBeNull();
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector("svg")?.getAttribute("focusable")).toBe("false");
  });

  it.each(["profile", "compact", "contextual"] as const)("distinguishes absent and unknown values in %s", (variant) => {
    const { container, rerender, getByText, queryByText } = render(<RatingBadge value={null} variant={variant} />);
    expect(getByText(variant === "profile" ? "Пока нет оценок" : "Нет оценок")).toBeTruthy();
    expect(container.textContent).not.toContain("0/5");
    rerender(<RatingBadge value={undefined} variant={variant} />);
    expect(getByText("Нет данных")).toBeTruthy();
    expect(queryByText(/нет оценок/i)).toBeNull();
    rerender(<RatingBadge value={Number.NaN} variant={variant} />);
    expect(getByText("Нет данных")).toBeTruthy();
    rerender(<RatingBadge value={Infinity} variant={variant} />);
    expect(getByText("Нет данных")).toBeTruthy();
  });

  it("uses a full profile label and no redundant contextual label", () => {
    const { container, rerender, getByText, queryByText } = render(<RatingBadge value={4.85} variant="profile" />);
    expect(getByText("Рейтинг оператора")).toBeTruthy();
    expect(container.textContent).toBe("Рейтинг оператора · 4,85/5");
    rerender(<RatingBadge value={4.85} variant="contextual" />);
    expect(container.textContent).toBe("4,85/5");
    expect(queryByText("Рейтинг оператора")).toBeNull();
    rerender(<RatingBadge value={4.85} variant="contextual" label="Средняя оценка ИИ" />);
    expect(container.firstElementChild?.getAttribute("title")).toBe("Средняя оценка ИИ: 4,85/5");
    expect(container.innerHTML).not.toContain("оператора");
  });
});
