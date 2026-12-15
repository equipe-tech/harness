for (const variable of ['HARNESS_DATABASE', 'HARNESS_PORT']) {
  Reflect.deleteProperty(process.env, variable)
}
