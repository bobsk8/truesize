// ✓ = already in your build (exact) · +X = what this import adds to it. Ctrl+. on lodash: lighter swap.
import { debounce } from 'lodash';
import { debounce as d2 } from 'lodash-es';
import dayjs from 'dayjs';
import moment from 'moment';
import { z } from 'zod';
import axios from 'axios';
import { createRoot } from 'react-dom/client';
import type { ZodType } from 'zod';
import { nanoid } from 'nanoid';

export const all = [debounce, d2, dayjs, moment, z, axios, createRoot, nanoid];
export type Schema = ZodType;
