// The diagram types in the docs use the same Redux Color family as Mermaid Live.
export function diagramTheme(dark: boolean) {
  return {
    theme: dark ? 'redux-dark-color' : 'redux-color',
    look: 'neo',
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    secure: [
      'secure',
      'securityLevel',
      'startOnLoad',
      'maxTextSize',
      'maxEdges',
      'suppressErrorRendering',
      'theme',
      'look',
      'themeVariables',
      'themeCSS',
      'htmlLabels',
    ],
  }
}
