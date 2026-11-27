// The tests render with React's browser server renderer, typed like `react-dom/server`.
declare module 'react-dom/server.browser' {
  export * from 'react-dom/server';
}
