import { withCommerce } from './commerce/entry'
import mediaWorker from './media/entry'

export { MediaRenderer } from './media/entry'

export default withCommerce(mediaWorker)
