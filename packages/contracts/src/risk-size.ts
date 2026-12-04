export const DEFAULT_RISK_SIZE_SCORING = Object.freeze({
  fileScoring: Object.freeze({ interval: 5, pointsPerInterval: 5, cap: 20 }),
  lineScoring: Object.freeze({ threshold: 200, points: 15 }),
});
