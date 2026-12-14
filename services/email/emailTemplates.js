const fs = require('fs');
const path = require('path');
const Handlebars = require('handlebars');

const TEMPLATES_DIR = path.join(__dirname, '..', '..', 'templates', 'emails');
const templateCache = new Map();

function escapeHtml(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

Handlebars.registerHelper('escape', function (text) {
  return escapeHtml(text);
});

Handlebars.registerHelper('eq', function (a, b) {
  return a === b;
});

Handlebars.registerHelper('if_eq', function (a, b, options) {
  if (a === b) {
    return options.fn(this);
  }
  return options.inverse(this);
});

// Load base template
let baseTemplate = null;
function loadBaseTemplate() {
  if (baseTemplate) return baseTemplate;
  const basePath = path.join(TEMPLATES_DIR, 'baseTemplate.html');
  if (fs.existsSync(basePath)) {
    const baseContent = fs.readFileSync(basePath, 'utf8');
    baseTemplate = Handlebars.compile(baseContent);
  }
  return baseTemplate;
}

function loadTemplate(templateName) {
  if (templateCache.has(templateName)) {
    return templateCache.get(templateName);
  }

  const templatePath = path.join(TEMPLATES_DIR, `${templateName}.html`);
  
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Template not found: ${templateName}`);
  }

  const templateContent = fs.readFileSync(templatePath, 'utf8');
  const template = Handlebars.compile(templateContent);
  templateCache.set(templateName, template);
  return template;
}

function renderTemplate(templateName, data) {
  const template = loadTemplate(templateName);
  const baseTpl = loadBaseTemplate();
  
  const context = {
    ...data,
    currentYear: new Date().getFullYear(),
  };

  // Render the specific template content first
  const content = template(context);
  
  // Then render the base template with the content
  const baseContext = {
    ...context,
    content: content,
  };
  
  return baseTpl(baseContext);
}

function clearCache() {
  templateCache.clear();
  baseTemplate = null;
}

module.exports = {
  renderTemplate,
  clearCache,
  loadTemplate,
};