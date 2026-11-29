// **薄入口**：上游按需深引用（`hostc/connection.js` 之类），
// 而我们只有少数几处用到，加一个入口免得每处各写一遍路径。
export { Connection } from './connection.js'
export {
  FrameType,
  decodeFrame,
  encodeFrame,
  encodeHead,
  encodeText,
} from './protocol/index.js'
