import type { ButtonHTMLAttributes } from 'react';

type Props = ButtonHTMLAttributes<HTMLButtonElement>;

/** The three treatments from the canvas (005 §3). */
export function PrimaryButton({ className = '', ...rest }: Props) {
  return <button type="button" className={`btn btn-primary ${className}`} {...rest} />;
}

export function SecondaryButton({ className = '', ...rest }: Props) {
  return <button type="button" className={`btn btn-secondary ${className}`} {...rest} />;
}

export function DangerButton({ className = '', ...rest }: Props) {
  return <button type="button" className={`btn btn-danger ${className}`} {...rest} />;
}
