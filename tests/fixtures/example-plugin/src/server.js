export default {
  events: {
    'server.started': async (e, ctx) => ctx.panel.console.send(e.server, 'say hello'),
  },
}
