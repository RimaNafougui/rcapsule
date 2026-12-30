/** Removes what an item cost, for viewers the owner hasn't shared prices with. */
export function hidePrice<T extends object>(
  item: T,
): Omit<T, "price" | "purchaseCurrency"> {
  const visible: T & { price?: unknown; purchaseCurrency?: unknown } = {
    ...item,
  };

  delete visible.price;
  delete visible.purchaseCurrency;

  return visible;
}
