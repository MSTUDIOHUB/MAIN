// Inputs are integer cents and an integer discount percentage.
export function discountedPrice(cents, percent) {
  return Math.floor(cents * percent / 100);
}
