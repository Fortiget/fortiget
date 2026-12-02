import { createAwsAdapters } from './aws-adapters';
import {
  runClassification,
  type ClassificationDependencies,
} from './classifier';

type DependencyFactory = () =>
  | ClassificationDependencies
  | Promise<ClassificationDependencies>;

export function createHandler(getDependencies: DependencyFactory) {
  let dependencies: ClassificationDependencies | undefined;
  return async (): Promise<void> => {
    dependencies ??= await getDependencies();
    return runClassification(dependencies);
  };
}

export const handler = createHandler(createAwsAdapters);
