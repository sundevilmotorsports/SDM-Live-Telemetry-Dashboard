import fixture from './config/__fixtures__/loggerConfig.json'
import canExtensions from './canExtensions.json'
import { composeLoggerConfig } from './config/schema'

const composed = composeLoggerConfig(fixture, canExtensions)
if (!composed.ok) throw new Error(`Invalid logger test fixture: ${JSON.stringify(composed.issues)}`)

export const testLoggerConfig = composed.config
