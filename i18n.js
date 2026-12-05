// i18n helper — aplikuje data-i18n atributy a poskytuje t() pro JS
// použití v HTML: <span data-i18n="save"></span>, placeholder: data-i18n-ph="search"
// použití v JS: t('save')
const t = (k, s) => browser.i18n.getMessage(k, s) || k;
// plurálový helper — cs/sk: 1 → _1, 2–4 → _2_4, jinak základ; ostatní jazyky vždy základ
const tp = (k, n, s2) => {
  const lang = browser.i18n.getUILanguage().split('-')[0];
  if ((lang === 'cs' || lang === 'sk') && browser.i18n.getMessage(k + '_1')) {
    const suf = n === 1 ? '_1' : (n >= 2 && n <= 4 ? '_2_4' : '');
    if (suf) return browser.i18n.getMessage(k + suf, s2 !== undefined ? [n, s2] : n) || browser.i18n.getMessage(k, n);
  }
  return browser.i18n.getMessage(k, s2 !== undefined ? [n, s2] : n) || k;
};
function applyI18n(root) {
  (root || document).querySelectorAll('[data-i18n]').forEach((el) => {
    const v = browser.i18n.getMessage(el.dataset.i18n);
    if (v) el.textContent = v;
  });
  (root || document).querySelectorAll('[data-i18n-ph]').forEach((el) => {
    const v = browser.i18n.getMessage(el.dataset.i18nPh);
    if (v) el.placeholder = v;
  });
  (root || document).querySelectorAll('[data-i18n-title]').forEach((el) => {
    const v = browser.i18n.getMessage(el.dataset.i18nTitle);
    if (v) el.title = v;
  });
  if (document.documentElement && browser.i18n.getUILanguage) {
    const rtl = ['ar', 'he', 'fa'].includes(browser.i18n.getUILanguage().split('-')[0]);
    document.documentElement.dir = rtl ? 'rtl' : 'ltr';
  }
}
document.addEventListener('DOMContentLoaded', () => applyI18n());
