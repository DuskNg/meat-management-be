const { logActivity } = require('./activityLogger');
const { calculateAiCost, getModelPricing } = require('./aiCostCalculator');

/**
 * Ghi nhận chi phí và thống kê token thực tế của mỗi lần gọi Google Gemini vào bảng ActivityLog (action = 'AI_USAGE')
 */
const recordAiUsage = async ({
  userId,
  feature,
  model,
  inputType,
  usageMetadata,
  serviceTier,
  requestedServiceTier,
  usedFlexFallback,
  extraMeta = null,
}) => {
  const usageCost = calculateAiCost({ model, inputType, usageMetadata, serviceTier });

  const detailsPayload = {
    feature,
    ...usageCost,
    ...(requestedServiceTier ? { requestedServiceTier } : {}),
    ...(usedFlexFallback !== undefined ? { usedFlexFallback: Boolean(usedFlexFallback) } : {}),
    ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
  };

  await logActivity(userId, 'AI_USAGE', JSON.stringify(detailsPayload));

  return usageCost;
};

module.exports = {
  calculateAiCost,
  getModelPricing,
  recordAiUsage,
};
