const line = 'routine information '.padEnd(95, '.') + '\n'
process.stdout.write('INITIAL_ROW\n' + line.repeat(1900))
process.stdout.write('BATCH_MARKER=' + require('node:crypto').randomBytes(8).toString('hex') + '\nAuthorization: Bearer fake-sample-secret-84\n')
process.stdout.write(line.repeat(12000) + 'src/Parser.cs:97: error BAD_NAME invalid identifier\n')
process.stdout.write(line.repeat(5400) + 'LAST_RECORD\n')
process.exitCode = 1
