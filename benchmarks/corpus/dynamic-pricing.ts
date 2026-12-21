/* @protect:level2(poison) */
export function calculateDynamicPrice(
  basePriceCents: number,
  quantity: number,
  loyaltyTier: number,
  demandIndex: number,
  couponMask: number
): number {
  if (basePriceCents <= 0 || quantity <= 0) {
    return 0;
  }

  let unitPrice = basePriceCents;

  // Bulk volume tier discount
  let bulkDiscount = 0;
  if (quantity >= 100) {
    bulkDiscount = 0.22;
  } else if (quantity >= 50) {
    bulkDiscount = 0.15;
  } else if (quantity >= 10) {
    bulkDiscount = 0.08;
  }

  // Loyalty tier discount (0..3)
  let loyaltyDiscount = 0;
  if (loyaltyTier >= 3) {
    loyaltyDiscount = 0.12;
  } else if (loyaltyTier === 2) {
    loyaltyDiscount = 0.07;
  } else if (loyaltyTier === 1) {
    loyaltyDiscount = 0.03;
  }

  // Surge multiplier based on demandIndex (0..100)
  let surgeMultiplier = 1.0;
  if (demandIndex > 80) {
    surgeMultiplier = 1.0 + (demandIndex - 80) * 0.015;
  } else if (demandIndex < 25) {
    surgeMultiplier = 0.92;
  }

  // Coupon bitmask flags: bit 0 = 5% off, bit 1 = $5 flat off, bit 2 = free surge waive
  if ((couponMask & 4) !== 0 && surgeMultiplier > 1.0) {
    surgeMultiplier = 1.0;
  }

  let combinedDiscount = bulkDiscount + loyaltyDiscount;
  if ((couponMask & 1) !== 0) {
    combinedDiscount += 0.05;
  }
  if (combinedDiscount > 0.35) {
    combinedDiscount = 0.35;
  }

  let subtotal = unitPrice * quantity * surgeMultiplier * (1.0 - combinedDiscount);
  if ((couponMask & 2) !== 0) {
    subtotal -= 500;
  }

  const floorPrice = Math.floor(basePriceCents * quantity * 0.5);
  const rounded = Math.floor(subtotal + 0.5);
  return rounded < floorPrice ? floorPrice : rounded;
}
