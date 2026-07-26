function normalizeAssertionType(type) {
  const value = (type || '').toLowerCase();
  if (value === 'asserttext' || value === 'assert-text' || value === 'text') {
    return 'assertText';
  }
  if (value === 'assertdisplay' || value === 'assert-display' || value === 'display') {
    return 'assertDisplay';
  }
  return 'assertDisplay';
}

function escapeForPlaywright(value) {
  return String(value || '').replace(/'/g, "\\'");
}

function buildAssertionStep(payload) {
  const assertionType = normalizeAssertionType(payload && payload.assertionType);
  const selector = payload && payload.selector ? payload.selector : {};
  const value = payload && payload.value ? payload.value : '';
  const text = payload && payload.text ? payload.text : value;

  const description = assertionType === 'assertText'
    ? `Assert text "${text}"`
    : `Assert display of ${selector.elementType || 'element'}`;

  const playwrightStep = assertionType === 'assertText'
    ? `expect(page.locator('${selector.css || ''}')).toContainText('${escapeForPlaywright(text)}')`
    : `expect(page.locator('${selector.css || ''}')).toBeVisible()`;

  return {
    type: 'assertion',
    assertionType,
    playwrightStep,
    action: 'assert',
    description,
    css: selector.css || '',
    xpath: selector.xpath || '',
    fullXPath: selector.fullXPath || '',
    recommendation: selector.recommendation || '',
    rank: selector.rank || 0,
    elementType: selector.elementType || '',
    predictedElementType: selector.predictedElementType || '',
    predictionSource: selector.predictionSource || '',
    predictionModel: selector.predictionModel || '',
    bestLabel: selector.bestLabel || '',
    value: text,
  };
}

module.exports = {
  buildAssertionStep,
  normalizeAssertionType,
};
