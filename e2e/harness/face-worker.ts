// The module worker the e2e runs backends in.
import { serve } from '../../src/worker/index';
import { yunet } from '../../src/yunet/index';

serve({ yunet: (options) => yunet(options) });
