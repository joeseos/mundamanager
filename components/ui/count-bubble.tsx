interface CountBubbleProps {
  count: number;
  /** Read by screen readers in place of the bare number. */
  label: string;
}

/**
 * Small green count on a button's top-right corner, e.g. open Advancements on
 * Add. The button needs `relative`. Renders nothing at zero.
 */
export function CountBubble({ count, label }: CountBubbleProps) {
  if (count <= 0) return null;
  return (
    <span
      className="pointer-events-none absolute -right-2 -top-2 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-green-500 px-1 text-xs font-semibold leading-none text-white ring-2 ring-card"
    >
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}
