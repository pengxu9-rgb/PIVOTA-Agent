FROM us-west1-docker.pkg.dev/pivota-shared/pivota/backend@sha256:133bee191fd10ad6cbcd9db24dd676fd9c780d412e308348090697adf2051723
WORKDIR /app
COPY app.py /app/agenpaz_card_pilot/app.py
ENV PYTHONPATH=/app
ENTRYPOINT ["python", "-m", "uvicorn"]
CMD ["app:app", "--app-dir", "/app/agenpaz_card_pilot", "--host", "0.0.0.0", "--port", "8080", "--no-access-log"]
