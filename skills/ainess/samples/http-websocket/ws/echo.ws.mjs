export default () => ({
  onMessage(connection, message) {
    return connection.send(message)
  },
})
