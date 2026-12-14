// ✓ = already in your build (exact) · +X = what this import adds to it.
import { debounce } from 'lodash';
import { debounce as d2 } from 'lodash-es';
import dayjs from 'dayjs';
import moment from 'moment';
import { z } from 'zod';
import axios from 'axios';
import type { ZodType } from 'zod';
import { nanoid } from 'nanoid';
import { createRoot } from 'react-dom/client';

export const all = [debounce, d2, dayjs, moment, z, axios, createRoot, nanoid];
export type Schema = ZodType;
