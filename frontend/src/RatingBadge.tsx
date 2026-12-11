type RatingBadgeProps = {
  value?: number | null;
  variant?: "profile" | "compact" | "contextual";
  label?: string;
};

const ratingFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });

export function RatingBadge({ value, variant = "compact", label = "Рейтинг оператора" }: RatingBadgeProps) {
  const rated = typeof value === "number" && Number.isFinite(value);
  const text = rated
    ? `${ratingFormat.format(value)}/5`
    : value === null
      ? variant === "profile" ? "Пока нет оценок" : "Нет оценок"
      : "Нет данных";
  const star = (
    <svg className="rating-star" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z" />
    </svg>
  );

  return (
    <span className={`rating-badge rating-badge--${variant}`} title={`${label}: ${text}`}>
      {variant === "contextual" ? star : (
        <span className="rating-label">
          {star}
          {variant === "profile" ? label : "Рейтинг"}
          <span className="rating-separator" aria-hidden="true"> · </span>
        </span>
      )}
      <span className={rated ? "rating-value" : "rating-empty"}>{text}</span>
    </span>
  );
}
