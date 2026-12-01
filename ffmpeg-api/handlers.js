const { createAnalyzeHandler } = require('./operations/analyze');
const {
  createNormalizeHandler,
  buildDynamicsFilter,
  joinAudioFilters,
} = require('./operations/normalize');
const { createProcessWavHandler } = require('./operations/process-wav');
const { createCleanMetadataHandler } = require('./operations/clean-metadata');
const { createConvertFormatHandler } = require('./operations/convert-format');
const { createTrimAudioHandler } = require('./operations/trim-audio');

module.exports = {
  buildDynamicsFilter,
  joinAudioFilters,
  createAnalyzeHandler,
  createNormalizeHandler,
  createProcessWavHandler,
  createCleanMetadataHandler,
  createConvertFormatHandler,
  createTrimAudioHandler,
};
